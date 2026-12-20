/**
 * 消息路由 + 消息类型识别（AI 分析的第一步，一次 LLM 调用）
 *
 * 顺序固定：Step1 政策锚点 → Step2 行业主题 → Step3 公司/评级共现 → Step4 传导链 → Step5 按层级定主类型。
 * 层级优先级 L1 政策 > L2 行业 > L3 公司 > L4 观点；硬规则：policy_anchor 非空时主类型只能是 L1，
 * 主题与标的只能作为次类型与传导链。锚点按「结构类」扫描（会议 / 规划 / 专有提法 / 量级信号 / 部委主体），
 * 命中 ≥ MIN_ANCHOR_CLASSES 类才算存在锚点——判定靠顺序与层级，不靠堆关键词。
 * 同一轮输出还带 message_type（五类，见 msgtype.mjs）。路由判定为 L1_宏观政策时走七步分支。
 * 置信度低于 REVIEW_THRESHOLD 的结果只进人工复核队列，调用方不得直接入库。
 */
import { chatJson } from './llm.mjs'
import { MESSAGE_TYPES, MESSAGE_TYPE_GUIDE, fallbackMessageType, normalizeMessageType } from './msgtype.mjs'

export const ROUTE_TYPES = {
  L1: ['L1_产业政策', 'L1_宏观政策'],
  L2: ['L2_行业主题'],
  L3: ['L3_公司动态'],
  L4: ['L4_研报推荐', 'L4_主题观点'],
}
export const ROUTE_LABELS = [...ROUTE_TYPES.L1, ...ROUTE_TYPES.L2, ...ROUTE_TYPES.L3, ...ROUTE_TYPES.L4]

/** 命中多少类锚点才算存在政策锚点 */
export const MIN_ANCHOR_CLASSES = 2
/** 低于该置信度只进人工复核队列，不直接入库 */
export const REVIEW_THRESHOLD = 0.7
/** 规则路径的置信度上限：规则只能给出可解释的确定性判断 */
export const MAX_RULES_CONFIDENCE = 0.9

const ANCHOR_CLASSES = {
  meeting: {
    label: '会议',
    weight: 0.3,
    re: /(?:中央|全国|政治局|国务院|中央财经委|财经委|国家发改委|发改委|工信部|工业和信息化部|国家能源局|能源局|央行|人民银行|财政部|国资委|证监会|金融监管总局|住建部|商务部|科技部|交通运输部)[^，。；、！？\n]{0,14}?(?:工作会议|全会|会议|座谈会|发布会)/g,
  },
  plan: {
    label: '规划',
    weight: 0.25,
    re: /(?:十[三四五六]五|第[一二三四五六七八九十]+个五年规划|五年规划|规划纲要|中长期规划|战略规划|专项规划|行动方案|实施方案|工作方案|指导意见|总体方案)/g,
  },
  slogan: {
    label: '专有提法',
    weight: 0.2,
    re: /「([^」\n]{2,16})」|“([^”\n]{2,16})”|"([^"\n]{2,16})"|『([^』\n]{2,16})』/g,
  },
  magnitude: {
    label: '量级信号',
    weight: 0.15,
    re: /(?:增长|增幅|提升|提高|下降|上调|下调|增加|减少|扩容|翻番)?\s*\d+(?:\.\d+)?\s*(?:万亿元|万亿|亿元|亿|个百分点|%|％)/g,
  },
  ministry: {
    label: '部委主体',
    weight: 0.15,
    re: /(?:中共中央|中央财经委|中央政治局|国务院|国家发改委|发改委|中国人民银行|人民银行|央行|财政部|工业和信息化部|工信部|国家能源局|能源局|国资委|证监会|金融监管总局|银保监会|住房和城乡建设部|住建部|商务部|科技部|交通运输部|国家统计局|统计局)/g,
  },
}

const MACRO_HINT = /(?:利率|降准|降息|存款准备金|货币政策|财政政策|逆回购|MLF|LPR|社融|CPI|PPI|GDP|汇率|中间价|流动性|国债收益率)/

const THEME_RE = /(?:强烈推荐|重点推荐|持续推荐|首次覆盖|推荐|看好|关注|布局|首选|主推)\s*([^，。；！？\n]{2,24}?(?:方向|板块|赛道|主线|产业链|环节|领域))/g
const INVEST_RE = /([一-龥]{2,10}?)(投资|建设|改造|扩容|招标|开工)/g
const SEGMENT_RE = /(?:环节|领域|细分|子行业)[：:为是]?\s*([^，。；\n]{2,40})/g
const RATING_RE = /(?:强烈推荐|重点推荐|持续推荐|首次覆盖|买入|增持|中性|减持|卖出|持有|跑赢|跑输|优于大市|目标价|评级)/g
const FORECAST_RE = /(?:盈利预测|业绩预测|净利预测|归母净利|EPS|PE|业绩指引|目标价)/g
const RESEARCH_RE = /(?:券商研报|研报|研究报告|投资建议|评级)/
const VIEWPOINT_RE = /(?:观点|看多|看空|看好|认为|预计|判断|展望)/
const CODE_RE = /\b(?:60|00|30|68)\d{4}\b/g
const NAME_CODE_RE = /([一-龥]{2,8})\s*[（(]\s*((?:60|00|30|68)\d{4})\s*[)）]/g

// 名词短语切分：数量词与连接词是边界，取边界后的最后一段作为节点名（如「十五五期间电网」→电网）
const HEAD_BOUNDARY = /(?:期间|目前|未来|预计|有望|将|的|和|与|及|在|对|为|是|以及|其中|全年|今年|明年|后续|进一步|持续|重点|[0-9０-９一二三四五六七八九十]+)/

function scan(re, text) {
  const rx = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g')
  const out = []
  let m
  while ((m = rx.exec(text))) {
    const inner = m.slice(1).find((g) => typeof g === 'string' && g.trim())
    const value = (inner || m[0]).trim()
    if (value) out.push({ text: value, index: m.index })
    if (!m[0]) rx.lastIndex++
  }
  return out
}

function uniq(list) {
  const seen = new Set()
  const out = []
  for (const item of list) {
    const key = String(item || '').trim()
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push(key)
  }
  return out
}

function clamp01(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return 0
  return Math.min(1, Math.max(0, n))
}

function toText(input) {
  if (typeof input === 'string') return input
  if (!input) return ''
  return [input.title, input.content].filter(Boolean).join('\n')
}

function levelOf(label) {
  if (ROUTE_TYPES.L1.includes(label)) return 1
  if (ROUTE_TYPES.L2.includes(label)) return 2
  if (ROUTE_TYPES.L3.includes(label)) return 3
  if (ROUTE_TYPES.L4.includes(label)) return 4
  return 0
}

/** Step1：按结构类扫描政策锚点，命中 ≥2 类才算存在锚点 */
export function scanPolicyAnchors(input) {
  const text = toText(input)
  const classes = []
  const hits = []
  let weight = 0
  for (const [key, def] of Object.entries(ANCHOR_CLASSES)) {
    const found = scan(def.re, text)
    if (!found.length) continue
    classes.push({ key, label: def.label, weight: def.weight, hits: uniq(found.map((x) => x.text)) })
    hits.push(...found)
    weight += def.weight
  }
  const anchors = uniq(hits.sort((a, b) => a.index - b.index).map((x) => x.text))
  const hasAnchor = classes.length >= MIN_ANCHOR_CLASSES
  return {
    hasAnchor,
    classes,
    anchors: hasAnchor ? anchors : [],
    anchorCandidates: anchors,
    policyWeight: hasAnchor ? Math.min(1, Number(weight.toFixed(2))) : 0,
    macro: MACRO_HINT.test(text),
  }
}

/** 名词短语取边界后的最后一段：数量词与连接词不进入节点名 */
function headNoun(run) {
  const parts = String(run || '').split(HEAD_BOUNDARY).filter(Boolean)
  return (parts.length ? parts[parts.length - 1] : String(run || '')).trim()
}

/** Step2：行业主题词（结构化抽取；外部词表只能补主题，不能改变层级） */
export function scanTheme(input, lexicon = []) {
  const text = toText(input)
  const terms = scan(THEME_RE, text).map((x) => headNoun(x.text)).filter((x) => x.length >= 2)
  const fromLexicon = (Array.isArray(lexicon) ? lexicon : []).filter((w) => w && text.includes(String(w)))
  const all = uniq([...terms, ...fromLexicon])
  return { terms: all, source: terms.length ? 'pattern' : fromLexicon.length ? 'lexicon' : 'none' }
}

/** Step3：公司名与评级/盈利预测共现 */
export function scanRecommendation(input) {
  const text = toText(input)
  const ratings = uniq(scan(RATING_RE, text).map((x) => x.text))
  const forecasts = uniq(scan(FORECAST_RE, text).map((x) => x.text))
  const codes = uniq(scan(CODE_RE, text).map((x) => x.text))
  const named = scan(NAME_CODE_RE, text).map((x) => x.text)
  const companies = uniq([...named, ...codes])
  const isResearch = RESEARCH_RE.test(text)
  const isViewpoint = VIEWPOINT_RE.test(text)
  // 评级/预测必须与研报体裁共现，单独出现「推荐」不算研报推荐
  const isResearchRecommendation = isResearch && (ratings.length > 0 || forecasts.length > 0)
  return { companies, ratings, forecasts, isResearch, isViewpoint, isResearchRecommendation }
}

function scanInvest(text) {
  const rx = new RegExp(INVEST_RE.source, 'g')
  const out = []
  let m
  while ((m = rx.exec(text))) {
    const head = headNoun(m[1])
    if (head.length >= 2) out.push(head + m[2])
    if (!m[0]) rx.lastIndex++
  }
  return uniq(out)
}

/** Step4：传导链（政策 → 投资节点 → 环节 → 个股；缺节点时用主题补位） */
export function buildTransmissionChain(anchor, theme, recommendation, input) {
  const text = toText(input)
  const invest = scanInvest(text)
  const segments = []
  for (const hit of scan(SEGMENT_RE, text)) {
    for (const part of hit.text.split(/[\/／、]|和|及|以及/)) {
      const seg = part.trim()
      if (seg.length >= 2 && seg.length <= 8) segments.push(seg)
    }
  }
  const nodes = [anchor.hasAnchor ? '政策' : '消息']
  nodes.push(...invest)
  if (segments.length) nodes.push(uniq(segments).join('/'))
  else if (theme.terms.length) nodes.push(theme.terms[0])
  if (recommendation.companies.length) nodes.push(uniq(recommendation.companies).join('、'))
  nodes.push('个股')
  return uniq(nodes).join('→')
}

/** Step5：按层级定主类型并输出多标签 */
function assemble(labels) {
  const valid = uniq(labels).filter((l) => levelOf(l) > 0).sort((a, b) => levelOf(a) - levelOf(b))
  if (!valid.length) return { primary: '', secondary: [] }
  return { primary: valid[0], secondary: valid.slice(1) }
}

/**
 * 硬规则执行器：LLM 与规则两条路径的输出都过这里。
 * policy_anchor 非空 → 主类型必须为 L1，模型给出的主题/观点主类型降为次类型。
 */
export function enforceRoute(raw = {}, scanResult = {}, input = '') {
  const anchorScan = scanResult.anchorScan || scanPolicyAnchors(input)
  const theme = scanResult.theme || scanTheme(input)
  const rec = scanResult.recommendation || scanRecommendation(input)

  const anchors = uniq([...(Array.isArray(raw.policy_anchor) ? raw.policy_anchor : []), ...anchorScan.anchors])
  const hasAnchor = anchors.length > 0
  const l1Label = anchorScan.macro ? 'L1_宏观政策' : 'L1_产业政策'

  const modelLabels = [raw.primary_type, ...(Array.isArray(raw.secondary_types) ? raw.secondary_types : [])]
    .map((x) => String(x || '').trim())
  const dropped = uniq(modelLabels.filter((l) => l && levelOf(l) === 0))
  const labels = modelLabels.filter((l) => levelOf(l) > 0)

  // 主题与标的必须保留为次类型，不允许单标签覆盖政策层
  if (hasAnchor) {
    if (!labels.some((l) => levelOf(l) === 1)) labels.unshift(l1Label)
    if (theme.terms.length && !labels.includes('L2_行业主题')) labels.push('L2_行业主题')
  } else if (theme.terms.length && !labels.some((l) => levelOf(l) === 2)) {
    labels.push('L2_行业主题')
  }
  if (rec.companies.length && !labels.includes('L3_公司动态')) labels.push('L3_公司动态')
  if (rec.isResearchRecommendation && !labels.includes('L4_研报推荐')) labels.push('L4_研报推荐')
  else if (!rec.isResearchRecommendation && rec.isViewpoint && !labels.some((l) => levelOf(l) === 4)) labels.push('L4_主题观点')

  let { primary, secondary } = assemble(labels)
  if (hasAnchor && levelOf(primary) !== 1) primary = l1Label
  secondary = uniq(secondary.filter((l) => l !== primary && levelOf(l) > 0))

  const modelPrimary = String(raw.primary_type || '').trim()
  const overridden = !!modelPrimary && modelPrimary !== primary
  const policyWeight = hasAnchor
    ? (anchorScan.anchors.length ? anchorScan.policyWeight : clamp01(raw.policy_weight))
    : 0

  const chainRaw = typeof raw.transmission_chain === 'string' ? raw.transmission_chain.trim() : ''
  const chain = chainRaw.includes('→')
    ? chainRaw
    : buildTransmissionChain(anchorScan, theme, rec, input)

  let confidence = clamp01(raw.confidence)
  if (overridden) confidence = Math.max(0, Number((confidence - 0.2).toFixed(2)))
  // 模型主类型是非法标签：其层级判断不可信，置信度封顶并强制复核
  const illegalPrimary = !!modelPrimary && levelOf(modelPrimary) === 0
  if (illegalPrimary) confidence = Math.min(confidence, 0.5)

  const notes = []
  if (hasAnchor) {
    notes.push(`命中政策锚点 ${anchorScan.classes.length} 类（${anchorScan.classes.map((c) => c.label).join('/')}，policy_weight=${policyWeight}）→ 主类型锁定 ${primary}，主题与标的只作次类型与传导链`)
  } else {
    notes.push(`未命中政策锚点（命中 ${anchorScan.classes.length} 类，阈值 ${MIN_ANCHOR_CLASSES}）→ 按最高层级定主类型 ${primary || '未判定'}`)
  }
  if (theme.terms.length) notes.push(`主题词：${theme.terms.join('、')}`)
  if (rec.companies.length || rec.ratings.length) notes.push(`标的/评级：${[...rec.companies, ...rec.ratings].join('、')}`)
  if (overridden) notes.push(`模型原主类型 ${modelPrimary} 已被层级规则改写为 ${primary}`)
  if (illegalPrimary) notes.push('模型主类型为非法标签，置信度封顶 0.5 并强制复核')
  if (dropped.length) notes.push(`丢弃非法标签：${dropped.join('、')}`)
  const routeNote = notes.join('；') + (raw.route_note ? `；模型说明：${String(raw.route_note).slice(0, 120)}` : '')

  const needsReview = confidence < REVIEW_THRESHOLD
  return {
    primary_type: primary,
    secondary_types: secondary,
    policy_anchor: anchors,
    theme: theme.terms.length ? theme.terms[0] : String(raw.theme || '').trim(),
    recommendation: {
      companies: rec.companies,
      ratings: rec.ratings,
      forecasts: rec.forecasts,
      isResearchReport: rec.isResearch,
    },
    transmission_chain: chain,
    policy_weight: policyWeight,
    route_note: routeNote,
    confidence,
    needs_review: needsReview,
    persistable: !needsReview,
    review_reason: needsReview ? `置信度 ${confidence} 低于阈值 ${REVIEW_THRESHOLD}，进人工复核队列，不直接入库` : '',
  }
}

/** 规则路径（无 LLM）：可解释、确定性，用作兜底与护栏 */
export function routeMessage(input, opt = {}) {
  const anchorScan = scanPolicyAnchors(input)
  const theme = scanTheme(input, opt.themeLexicon)
  const rec = scanRecommendation(input)
  const base = 0.5
    + 0.08 * anchorScan.classes.length
    + (theme.terms.length ? 0.1 : 0)
    + (rec.ratings.length || rec.forecasts.length ? 0.1 : 0)
  const confidence = Math.min(MAX_RULES_CONFIDENCE, Number(base.toFixed(2)))
  return enforceRoute({ confidence }, { anchorScan, theme, recommendation: rec }, input)
}

const ROUTE_RULES = `你是消息路由分类器，服务对象是 A 股投研消息流。
先判断是否存在L1政策锚点（会议/规划/专有提法/量级信号），存在则主类型为政策，主题和标的只能作为次类型和传导链。
判定顺序固定：Step1 政策锚点 → Step2 行业主题 → Step3 公司与评级共现 → Step4 传导链 → Step5 按层级定主类型。
层级优先级：L1 政策 > L2 行业 > L3 公司 > L4 观点；主类型取出现的最高层级，其余层级必须写进 secondary_types。
政策锚点按结构识别：会议（中央/国务院/部委工作会议等）、规划（五年规划/行动方案等）、专有提法（带引号的提法）、量级信号（金额/幅度/增速）、部委主体；命中 ≥2 类才算存在锚点。
policy_anchor 是必检字段：只要消息里出现上述锚点原文，必须原样保留在 policy_anchor 里，不得省略、不得改写。
transmission_chain 用「→」连接，起点是政策或消息，终点是个股。`

/**
 * 路由 + 消息类型合并提示词：同一条消息、同一轮推理同时给出层级路由与五类消息类型，
 * 不再为类型识别单独发一次请求。
 */
export const TRIAGE_SYSTEM = `${ROUTE_RULES}
同时判断消息类型 message_type：
${MESSAGE_TYPE_GUIDE}
严格输出一个 JSON 对象，不要解释性文字、不要 markdown 代码块：
{
  "policy_anchor": ["锚点原文"],
  "theme": "行业主题词",
  "recommendation": {"companies": ["公司名或代码"], "ratings": ["评级词"], "forecasts": ["盈利预测词"]},
  "transmission_chain": "政策→…→个股",
  "primary_type": "${ROUTE_LABELS.join('|')}",
  "secondary_types": ["次类型"],
  "policy_weight": 0.0到1.0,
  "route_note": "主类型判定依据，不超过80字",
  "confidence": 0.0到1.0,
  "message_type": "${MESSAGE_TYPES.join('|')}",
  "message_type_reason": "类型判定依据，不超过40字",
  "message_type_confidence": 0.0到1.0
}`

export function buildTriageMessages(event, anchorScan = null) {
  const title = String((event && event.title) || '').trim()
  const content = String((event && event.content) || '').trim()
  const candidates = anchorScan && anchorScan.anchorCandidates && anchorScan.anchorCandidates.length
    ? `规则扫描到的锚点候选（必须原样保留在 policy_anchor 中，不得省略）：${anchorScan.anchorCandidates.join('、')}`
    : '规则扫描未发现锚点候选：若无政策锚点，主类型按最高层级取 L2/L3/L4。'
  const user = [
    title ? `消息标题：${title.slice(0, 300)}` : '',
    content && content !== title ? `消息正文：${content.slice(0, 4000)}` : '',
    `来源：${(event && event.source) || '未标注'}`,
    candidates,
  ].filter(Boolean).join('\n')
  return [
    { role: 'system', content: TRIAGE_SYSTEM },
    { role: 'user', content: user },
  ]
}

/**
 * LLM 路径：一次调用同时产出路由与消息类型。模型输出后一律过 enforceRoute，
 * 锚点由规则扫描兜底，层级硬规则不被模型覆盖。
 * @returns {Promise<{route: object, messageType: object}>} 模型失败时路由回落规则路径、类型回落「其他」
 */
export async function routeAndClassify(event, env, opt = {}) {
  const input = toText(event)
  const scans = {
    anchorScan: scanPolicyAnchors(input),
    theme: scanTheme(input, opt.themeLexicon),
    recommendation: scanRecommendation(input),
  }
  try {
    const { parsed, model } = await chatJson(
      buildTriageMessages(event, scans.anchorScan),
      env,
      (p) => !!p && typeof p.primary_type === 'string' && p.primary_type.trim().length > 0,
      opt.onEvent,
      { stage: 'route' },
      {
        deadline: opt.deadline,
        signal: opt.signal,
        timeoutMs: opt.timeoutMs,
        logContext: opt.logContext,
        maxTokens: Number(env.ROUTE_MAX_TOKENS) || 2048,
      },
    )
    return {
      route: { ...enforceRoute(parsed, scans, input), source: 'llm', model },
      messageType: {
        ...normalizeMessageType({
          type: parsed.message_type,
          reason: parsed.message_type_reason,
          confidence: parsed.message_type_confidence,
        }),
        source: 'llm',
      },
    }
  } catch (err) {
    if (err && (err.code === 'TASK_DEADLINE' || err.code === 'TASK_CANCELLED' || err.code === 'TASK_TIMEOUT')) throw err
    console.warn('[route] LLM 路由失败，回落规则路径：' + String((err && err.message) || err).slice(0, 200))
    return {
      route: { ...routeMessage(input, opt), source: 'rules-fallback' },
      messageType: fallbackMessageType(),
    }
  }
}
