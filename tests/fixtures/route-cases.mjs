/**
 * 消息路由回归用例与断言（无副作用，供 tests/route.test.mjs 与 scripts/route-regression.mjs 共用）
 */
import { scanPolicyAnchors } from '../../workers/analyze/route.mjs'

/** 回归用例：标题为用户给出的原文，正文按断言 3/4 要求补齐（十五五 / 4万亿 / 增长40% / 特高压 / 配网） */
export const REGRESSION_CASE = {
  title: '券商研报《再再call！中央经济工作会议再次强调“六张网”重要地位，持续推荐电力设备内需方向！》',
  content: '中央经济工作会议再次强调“六张网”重要地位。“十五五”期间电网投资有望达4万亿，较“十四五”增长40%。持续推荐电力设备内需方向，重点环节：特高压/配网。',
  source: '券商研报',
}

export const REQUIRED_ANCHORS = ['中央经济工作会议', '六张网', '十五五', '4万亿']
export const REQUIRED_CHAIN = '政策→电网投资→特高压/配网→个股'

export function checkCase(result) {
  const secondary = Array.isArray(result.secondary_types) ? result.secondary_types : []
  const anchors = Array.isArray(result.policy_anchor) ? result.policy_anchor : []
  const chain = String(result.transmission_chain || '')
  return [
    { name: '断言1 primary_type == L1_产业政策', pass: result.primary_type === 'L1_产业政策', detail: result.primary_type },
    {
      name: '断言2 secondary_types 含 L2_行业主题 与 L4_研报推荐',
      pass: secondary.includes('L2_行业主题') && secondary.includes('L4_研报推荐'),
      detail: secondary.join(',') || '(空)',
    },
    {
      name: '断言3 policy_anchor 保留四个必需锚点',
      pass: REQUIRED_ANCHORS.every((a) => anchors.includes(a)),
      detail: anchors.join('、') || '(空)',
    },
    {
      name: '断言4 transmission_chain 含政策→电网投资→特高压/配网→个股',
      pass: chain.length > 0 && chain.includes(REQUIRED_CHAIN),
      detail: chain || '(空)',
    },
    {
      name: '断言5 不存在 primary_type=电网主题观点 且 secondary_types 为空',
      pass: !(result.primary_type === '电网主题观点' && secondary.length === 0) && /^L[1-4]_/.test(String(result.primary_type || '')),
      detail: `${result.primary_type} / ${secondary.length} 个次类型`,
    },
    {
      name: 'route_note 可见（主类型判定依据）',
      pass: typeof result.route_note === 'string' && result.route_note.length > 0,
      detail: result.route_note || '(空)',
    },
  ]
}

/** 锚点保留率：扫描到的锚点是否全部出现在最终 policy_anchor 中 */
export function anchorRetention(messages, route) {
  let total = 0
  let kept = 0
  const rows = []
  for (const item of messages) {
    const scan = scanPolicyAnchors(item)
    if (!scan.hasAnchor) continue
    const result = route(item)
    const anchors = Array.isArray(result.policy_anchor) ? result.policy_anchor : []
    const missing = scan.anchors.filter((a) => !anchors.includes(a))
    total++
    if (!missing.length) kept++
    rows.push({ title: String(item.title || item.content || '').slice(0, 40), anchors: scan.anchors, missing, primary: result.primary_type })
  }
  return { total, kept, rate: total ? kept / total : 1, rows }
}
