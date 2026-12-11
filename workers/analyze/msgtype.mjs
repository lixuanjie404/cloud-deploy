/**
 * 消息类型识别（AI 分析的第一步）
 *
 * 八类：宏观策略 / 复盘 / 主题观点 / 资讯汇总 / 政策 / 文件图片分享 / 其他（券商研报、快报、公司调研、交流纪要）。
 * 仅「宏观策略」走 macro.mjs 的七步分支，其余类型保持原有六段式催化推演路径。
 * 识别失败不阻断分析：按「其他」处理，走原路径（任务级超时/取消仍向上抛）。
 */
import { chatWithTools } from './llm.mjs'

export const MESSAGE_TYPES = ['宏观策略', '复盘', '主题观点', '资讯汇总', '政策', '文件图片分享', '其他']

const SYSTEM = `你是消息类型分类器。把给定消息归入以下类别之一：
- 宏观策略：利率、流动性、汇率、财政与货币政策、经济数据、地产政策、外部冲击、产业监管等会影响整体市场或大类资产定价的消息
- 复盘：对已发生行情或事件的回顾与总结
- 主题观点：对某个行业、板块或标的的观点、看多看空与推演
- 资讯汇总：多条资讯、行情播报、数据快讯的罗列
- 政策：具体行业或公司的政策文件、通知、批复
- 文件图片分享：纯图片、文件、PPT、截图转发，正文信息很少
- 其他：券商研报、快报、公司调研、交流纪要等不属于以上类别的内容
只有当消息会系统性影响利率、流动性、汇率或整体盈利预期时才选「宏观策略」；有歧义时优先选更具体的类别。
严格输出一个 JSON 对象，不要解释性文字、不要 markdown 代码块：
{"type": "上述类别之一", "reason": "判定依据，不超过40字", "confidence": 0.0到1.0}`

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

export function buildClassifyMessages(event) {
  const title = String((event && event.title) || '').trim()
  const content = String((event && event.content) || '').trim()
  const user = [
    title ? `消息标题：${title.slice(0, 300)}` : '',
    content && content !== title ? `消息正文：${content.slice(0, 2000)}` : '',
    `来源：${(event && event.source) || '未标注'}`,
  ].filter(Boolean).join('\n')
  return [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: user },
  ]
}

/**
 * @returns {Promise<{type:string, reason:string, confidence:number, source:'llm'|'fallback'}>}
 */
export async function classifyMessageType(event, env, opt = {}) {
  try {
    const { parsed } = await chatWithTools(buildClassifyMessages(event), env, {
      tools: null,
      maxRounds: 1,
      isValid: (p) => !!p && typeof p.type === 'string' && !!p.type.trim(),
      onEvent: opt.onEvent,
      providers: opt.providers,
      traceMeta: { stage: 'msgtype' },
      logContext: opt.logContext,
      signal: opt.signal,
      deadline: opt.deadline,
      timeoutMs: opt.timeoutMs,
    })
    return { ...normalizeMessageType(parsed), source: 'llm' }
  } catch (err) {
    if (err && (err.code === 'TASK_DEADLINE' || err.code === 'TASK_CANCELLED' || err.code === 'TASK_TIMEOUT')) throw err
    console.warn('[msgtype] 消息类型识别失败，按原路径分析：' + String((err && err.message) || err).slice(0, 200))
    return { type: '其他', reason: '类型识别失败，按默认路径分析', confidence: 0, source: 'fallback' }
  }
}
