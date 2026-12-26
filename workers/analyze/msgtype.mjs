/**
 * 消息类型定义（五类）与输出归一
 *
 * 类型识别已并入消息路由（route.mjs 的 routeAndClassify）：两者读同一条消息、判同一件事，
 * 拆成两次 LLM 只是多烧一轮额度与几十秒。五类消息各有独立关注重点，
 * 在 templates.mjs 的 TEMPLATES 中定义，由 classifyEvent 按关键词预选、
 * LLM 分类结果用于最终展示与路由决策。
 */
export const MESSAGE_TYPES = ['政策', '产业进度', '个股推荐', '券商报告及复盘', '消息早报']

/** 写进路由提示词的类别口径与各自关注重点 */
export const MESSAGE_TYPE_GUIDE = `- 政策：政府或监管部门发布的政策文件、通知、规划纲要、法规条例、监管措施、会议决议等。关注政策是否有持续性（后续配套与执行细则）、政策的上下游传导链、对哪些方向有正向影响
- 产业进度：技术突破、量产进展、研发成果、产业事件（投产/扩产/订单/认证/导入等）。关注技术成熟度与量产节点、产业链各环节受益节奏、竞争格局变化
- 个股推荐：对具体 A 股标的的推荐、评级、目标价、买入/增持建议、调研纪要。关注推荐逻辑的支撑依据、估值与业绩的匹配度、与市场共识的分歧点
- 券商报告及复盘：券商研究报告、市场复盘、行情回顾、策略分析。关注报告的主观性与立场偏差、核心观点的逻辑自洽性、与历史观点的一致性
- 消息早报：多条资讯汇总、快讯、要闻播报、数据快报、晨午晚报。关注信息筛选与优先级排序、多条消息的交叉验证、整体情绪方向
有歧义时优先选更具体的类别；宏观层面的政策（利率、流动性、汇率等）归入「政策」。`

/** 常见别名 → 规范类别 */
const TYPE_ALIASES = [
  [/券商研报|券商报告|研报|研究报告/, '券商报告及复盘'],
  [/产业进展|产业动态|行业进展/, '产业进度'],
  [/个股推荐|标的推荐|股票推荐/, '个股推荐'],
  [/政策利好|政策文件|监管政策/, '政策'],
  [/早报|快讯|要闻|资讯汇总|简讯/, '消息早报'],
]

/** 模型输出归一为合法类别；无法识别时落到「消息早报」 */
export function normalizeMessageType(raw) {
  const text = String((raw && raw.type) || '').trim()
  // 精确匹配优先
  let type = MESSAGE_TYPES.find((t) => text === t)
  // 包含匹配：输入文本包含类别名（如"政策（货币政策）"）
  if (!type) type = MESSAGE_TYPES.find((t) => text.includes(t))
  // 别名匹配：常见缩写/变体映射到规范类别
  if (!type) {
    for (const [re, target] of TYPE_ALIASES) {
      if (re.test(text)) { type = target; break }
    }
  }
  if (!type) type = '消息早报'
  const confidence = Number(raw && raw.confidence)
  return {
    type,
    reason: String((raw && raw.reason) || '').slice(0, 60),
    confidence: Number.isFinite(confidence) ? Math.min(1, Math.max(0, confidence)) : 0,
  }
}

/** 识别失败时的兜底：不阻断分析，按默认路径分析 */
export function fallbackMessageType(reason = '类型识别失败，按默认路径分析') {
  return { type: '消息早报', reason, confidence: 0, source: 'fallback' }
}
