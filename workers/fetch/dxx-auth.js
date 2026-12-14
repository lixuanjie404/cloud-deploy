/**
 * duanxianxia 登录与 token 管理
 *
 * token 是 JWT，签发后 3 天过期，且每次登录生成的字符串都不同——因此不落任何静态变量，
 * 统一在运行时动态获取：
 *   getDxxToken(env)   进程内缓存（未过期直接用）→ 账号密码登录拿新 token
 *   verifyOpsAuth()    运维接口鉴权：调用方 token 交上游校验 + 比对账号 uid
 *
 * 凭证：env.DXX_USERNAME / env.DXX_PASSWORD（本地 .dev.vars，线上 wrangler secret）。
 * 未配置凭证时 getDxxToken 返回 ''，调用方按无 token 降级。
 * 安全：token 与口令不写日志；登录失败只记原因，由调用方降级。
 */

const LOGIN_URL = 'https://api.duanxianxia.com/req/login'
// 距过期不足这个时间就视为不可用，提前换新
const SKEW_MS = 10 * 60 * 1000

/** 模块级缓存：一个 Worker 实例存活期内只登录一次（约 3 天内有效） */
let cached = null // { token, expMs }
let inflight = null

/** 解析 JWT 的过期时间（毫秒时间戳）；不是合法 JWT 返回 null */
function jwtPayload(token) {
  try {
    const part = String(token || '').split('.')[1]
    if (!part) return null
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/')
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4)
    const bin = atob(padded)
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0))
    return JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    return null
  }
}

export function jwtExpMs(token) {
  const payload = jwtPayload(token)
  return payload && Number.isFinite(payload.exp) ? payload.exp * 1000 : null
}

/** JWT 的 sub（duanxianxia 账号 uid）；解析不到返回 '' */
export function jwtSub(token) {
  const payload = jwtPayload(token)
  return payload && payload.sub != null ? String(payload.sub) : ''
}

/** token 是否可用于请求：非空，且（无法解析过期时间 或 距过期还有余量） */
export function tokenUsable(token, now = Date.now()) {
  if (!token) return false
  const exp = jwtExpMs(token)
  return exp == null || exp - now > SKEW_MS
}

/**
 * 账号密码登录，返回新 token
 * @returns {Promise<string>} 失败抛错
 */
export async function loginDxx(env) {
  const user = String(env.DXX_USERNAME || '').trim()
  const pass = String(env.DXX_PASSWORD || '')
  if (!user || !pass) throw new Error('未配置 DXX_USERNAME / DXX_PASSWORD')
  const res = await fetch(LOGIN_URL, {
    method: 'POST',
    headers: {
      accept: '*/*',
      'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
      origin: 'https://duanxianxia.com',
      referer: 'https://duanxianxia.com/',
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
    },
    body: 'username=' + encodeURIComponent(user) + '&password=' + encodeURIComponent(pass),
    signal: AbortSignal.timeout(15000),
  })
  if (!res.ok) throw new Error('登录接口 HTTP ' + res.status)
  const payload = await res.json()
  const token = payload && payload.data && payload.data.access_token
  if (!token) throw new Error('登录响应缺少 access_token（code=' + (payload && payload.code) + '）')
  return String(token)
}

/**
 * 动态获取可用 token：进程内缓存未过期的直接用，否则重新登录。
 * 并发调用共享同一次登录。
 * @returns {Promise<string>} 取不到返回 ''（调用方按无 token 降级）
 */
export async function getDxxToken(env) {
  if (cached && tokenUsable(cached.token)) return cached.token
  if (!(env && env.DXX_USERNAME && env.DXX_PASSWORD)) return ''
  if (!inflight) {
    inflight = loginDxx(env)
      .then((token) => {
        cached = { token, expMs: jwtExpMs(token) }
        console.log('[dxx-auth] 登录成功，token 有效期至 ' + (cached.expMs ? new Date(cached.expMs).toISOString() : '未知'))
        return token
      })
      .catch((err) => {
        console.log('[dxx-auth] 登录失败: ' + String(err.message || err).slice(0, 160))
        return ''
      })
      .finally(() => { inflight = null })
  }
  return inflight
}

/** 强制重新登录（token 被上游提前吊销时用）；失败返回 '' */
export async function refreshDxxToken(env) {
  cached = null
  if (!(env && env.DXX_USERNAME && env.DXX_PASSWORD)) return ''
  try {
    const token = await loginDxx(env)
    cached = { token, expMs: jwtExpMs(token) }
    return token
  } catch (err) {
    console.log('[dxx-auth] 重新登录失败: ' + String(err.message || err).slice(0, 160))
    return ''
  }
}

/** 上游校验通过的 token 缓存（运维接口调用频率低，10 分钟内不重复校验） */
const verified = new Map() // bearer -> 过期时间戳
const VERIFY_TTL_MS = 10 * 60 * 1000

/** 把 token 交给上游校验；有效返回账号 uid，否则 '' */
async function upstreamUid(bearer) {
  try {
    const res = await fetch('https://api.duanxianxia.com/req/getUserInfo', {
      headers: { Authorization: 'Bearer ' + bearer, Accept: '*/*', Referer: 'https://duanxianxia.com/' },
      signal: AbortSignal.timeout(6000),
    })
    if (!res.ok) return ''
    const payload = await res.json()
    const uid = payload && payload.data && payload.data.uid
    return uid != null ? String(uid) : ''
  } catch {
    return ''
  }
}

/**
 * 运维接口鉴权（/api/sector-share/refresh、/api/report/push 等）：
 * Authorization: Bearer <token>。token 必须是未过期的 duanxianxia JWT，
 * 上游校验有效（GET api.duanxianxia.com/req/getUserInfo，篡改 / 缺失返 401），
 * 且账号 uid 与本系统账号一致。token 每次登录都不同，只能交上游校验，不能字符串比对。
 * @returns {Promise<boolean>}
 */
export async function verifyOpsAuth(request, env) {
  const header = String((request && request.headers && request.headers.get('Authorization')) || '')
  if (!header.startsWith('Bearer ')) return false
  const bearer = header.slice(7)
  if (!bearer) return false

  const now = Date.now()
  const hit = verified.get(bearer)
  if (hit && hit > now) return true
  const exp = jwtExpMs(bearer)
  if (exp == null || exp <= now) return false
  const own = await getDxxToken(env)
  const ownSub = jwtSub(own)
  if (!ownSub) return false
  const uid = await upstreamUid(bearer)
  if (uid !== ownSub) return false
  if (verified.size > 20) verified.clear()
  verified.set(bearer, Math.min(now + VERIFY_TTL_MS, exp))
  return true
}
