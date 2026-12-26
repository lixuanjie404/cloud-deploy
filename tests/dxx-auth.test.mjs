// duanxianxia token 管理：JWT 解析 / 可用性判断 / 运维鉴权（固定密钥路径；不联网）
import test from 'node:test'
import assert from 'node:assert/strict'
import { jwtExpMs, jwtSub, tokenUsable, verifyOpsAuth } from '../workers/fetch/dxx-auth.js'

/** 造一个只用于解析测试的假 JWT（签名段无意义，模块不校验签名） */
function fakeJwt(payload) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
  return b64({ alg: 'HS256', typ: 'JWT' }) + '.' + b64(payload) + '.sig'
}

const req = (bearer) => ({ headers: { get: (k) => (k === 'Authorization' && bearer != null ? 'Bearer ' + bearer : null) } })

test('jwtExpMs / jwtSub：解析过期时间与账号 uid，非法输入返回空', () => {
  const exp = Math.floor(Date.now() / 1000) + 3 * 86400
  const t = fakeJwt({ sub: '3351', exp, aud: ['duanxianxia.com'] })
  assert.equal(jwtExpMs(t), exp * 1000)
  assert.equal(jwtSub(t), '3351')
  assert.equal(jwtExpMs('not-a-jwt'), null)
  assert.equal(jwtSub(''), '')
})

test('tokenUsable：过期或临近过期的 token 不可用，无 exp 的 token 视为可用', () => {
  const now = Date.now()
  const fresh = fakeJwt({ sub: '1', exp: Math.floor(now / 1000) + 3600 })
  const expiring = fakeJwt({ sub: '1', exp: Math.floor(now / 1000) + 60 })
  const expired = fakeJwt({ sub: '1', exp: Math.floor(now / 1000) - 60 })
  assert.equal(tokenUsable(fresh, now), true)
  assert.equal(tokenUsable(expiring, now), false)
  assert.equal(tokenUsable(expired, now), false)
  assert.equal(tokenUsable('', now), false)
  assert.equal(tokenUsable('opaque-token-without-exp', now), true)
})

test('verifyOpsAuth：无静态密钥可比对时，缺失 / 不匹配 / 无法判定一律拒绝', async () => {
  // 未配凭证且无静态 token：本系统拿不到 own uid，判定不了 → 全部拒绝
  const env = {}
  const forged = fakeJwt({ sub: '3351', exp: Math.floor(Date.now() / 1000) + 3600 })
  assert.equal(await verifyOpsAuth(req(forged), env), false)
  assert.equal(await verifyOpsAuth(req(null), env), false)
  assert.equal(await verifyOpsAuth(req(''), env), false)
  assert.equal(await verifyOpsAuth(req('opaque-string'), env), false)
  // 过期 JWT：解析出 exp 已过期 → 拒绝（不发起上游校验）
  const envWithCred = { DXX_USERNAME: 'u', DXX_PASSWORD: 'p' }
  const expiredJwt = fakeJwt({ sub: '3351', exp: Math.floor(Date.now() / 1000) - 60 })
  assert.equal(await verifyOpsAuth(req(expiredJwt), envWithCred), false)
  // 未带 Bearer 前缀
  const noBearer = { headers: { get: () => 'anything' } }
  assert.equal(await verifyOpsAuth(noBearer, envWithCred), false)
})
