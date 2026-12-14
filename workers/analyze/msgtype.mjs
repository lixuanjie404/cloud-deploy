/**
 * 消息类型定义（八类）与输出归一
 *
 * 类型识别已并入消息路由（route.mjs 的 routeAndClassify）：两者读同一条消息、判同一件事，
 * 拆成两次 LLM 只是多烧一轮额度与几十秒。仅「宏观策略」走 macro.mjs 的七步分支，
 * 其余类型保持原有六段式催化推演路径。
 */
export const MESSAGE_TYPES = ['宏观策略', '复盘', '主题观点', '资讯汇总', '政策', '文件图片分享', '其他']

/** 写进路由提示词的类别口径 */
export const MESSAGE_TYPE_GUIDE = `- 宏观策略：利率、流动性、汇率、财政与货币政策、经济数据、地产政策、外部冲击、产业监管等会影响整体市场或大类资产定价的消息
- 复盘：对已发生行情或事件的回顾与总结
- 主题观点：对某个行业、板块或标的的观点、看多看空与推演
- 资讯汇总：多条资讯、行情播报、数据快讯的罗列
- 政策：具体行业或公司的政策文件、通知、批复
- 文件图片分享：纯图片、文件、PPT、截图转发，正文信息很少
- 其他：券商研报、快报、公司调研、交流纪要等不属于以上类别的内容
只有当消息会系统性影响利率、流动性、汇率或整体盈利预期时才选「宏观策略」；有歧义时优先选更具体的类别。`

/** 模型输出归一为合法类别；无法识别时落到「其他」 */
export function normalizeMessageType(raw) {
  const text = String((raw && raw.type) || '').trim()
  const type = MESSAGE_TYPES.find((t) => text === t) || MESSAGE_TYPES.find((t) => text.includes(t)) || '其他'
  const confidence = Number(raw && raw.confidence)
  return {
    type,
    reason: String((raw && raw.reason) || '').slice(0, 60),
    confidence: Number.isFinite(confidence) ? Math.min(1, Math.max(0, confidence)) : 0,
  }
}

/** 识别失败时的兜底：不阻断分析，按默认路径走 */
export function fallbackMessageType(reason = '类型识别失败，按默认路径分析') {
  return { type: '其他', reason, confidence: 0, source: 'fallback' }
}
