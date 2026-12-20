/**
 * 收盘日报 · 明日看点（LLM 归纳层，设计 §7.5B/C）
 *
 * 输入限定为当日客观数据（规则层指标 + 日报摘要），不联网、不调工具；
 * 复用 analyze/llm.mjs chatJson 走 LLM_CHAIN 通道链，报文自动落 catalyst_llm_log（stage=report_outlook）。
 *
 * 输出经确定性核验：禁词、标的必须在输入白名单内、证据数字必须能在输入中找到；
 * 违规带反馈重写一次，仍不过的条目丢弃；有效条目 <2 时用规则版兜底，日报不因 LLM 失败而不发。
 */

import { chatJson } from '../analyze/llm.mjs'
import { ruleFallback } from './persistence.mjs'

const SYSTEM = `你是 A 股市场日报的编辑，任务是把给定的当日客观指标归纳成 3-5 条「明日看点」。
这不是预测明日涨跌，而是一张验证清单：每条写明日用什么可观察的事实判断今日结构的延续或消退。

硬性约束：
1. 只能使用输入 JSON 里出现的信息；禁止补充输入之外的个股、板块、新闻或你记忆中的任何数据。
2. points 3-5 条，每条必须包含 topic / evidence / structure / confirmTomorrow / invalidate 五个字段。
3. structure 只能取：延续、分化、减弱、待观察。数据互相矛盾时写"待观察"，不得强行给方向。
4. evidence 必须引用输入中的指标名与数值，数字必须与输入完全一致，禁止换算或推算新统计量。
5. confirmTomorrow 与 invalidate 必须是可量化的明日观察条件（含具体数字或明确的比较基准），不是结论。
6. watch 为 0-5 个值得继续观察的标的，name 必须逐字出现在输入中；why 写它出现在哪项数据里。
7. 全文禁止出现：买卖、建议、推荐、目标价、仓位、看好/看空、"预计上涨/下跌"等任何方向性措辞；
   禁止使用"应该会""大概率""建议关注"等表述。summary 为一句话中性总结。
只输出 JSON，不要输出解释文字。格式：
{"points":[{"topic":"","evidence":"","structure":"延续|分化|减弱|待观察","confirmTomorrow":"","invalidate":""}],
"watch":[{"name":"","why":""}],"summary":""}`

/** 方向性措辞禁词（确定性核验第一关；"净买"等中性数据词不在其列） */
const FORBIDDEN =
  /(建议|推荐|目标价|加仓|减仓|建仓|清仓|止盈|止损|看好|看多|看空|看淡|必涨|必跌|将会?[涨跌]|即将[涨跌]|大概率[涨跌]|预计.{0,8}(上涨|下跌|[涨跌])|可以?(买入|卖出|买|卖)|值得关注|重点关注)/

const STRUCTURES = new Set(['延续', '分化', '减弱', '待观察'])

/** 输入里的允许主题：指标 label + 板块连续性中的板块名 + 日报摘要里出现过的板块名 */
function allowedTopics(indicators, digest) {
  const set = new Set(indicators.map((i) => i.label))
  for (const i of indicators) {
    const m = String(i.text || '').match(/([\u4e00-\u9fa5A-Za-z0-9]+) 占比/g) || []
    for (const t of m) set.add(t.replace(' 占比', ''))
  }
  for (const s of (digest && digest.sectors) || []) if (s && s.name) set.add(s.name)
  for (const s of (digest && digest.snapshotPlates) || []) if (s && s.name) set.add(s.name)
  set.add('连板梯队')
  set.add('昨日涨停表现')
  set.add('市场整体')
  set.add('人气榜')
  return set
}

/** schema 校验（chatJson 的 isValid） */
export function validateSchema(parsed) {
  if (!parsed || typeof parsed !== 'object') return false
  if (!Array.isArray(parsed.points) || parsed.points.length < 1 || parsed.points.length > 8) return false
  for (const p of parsed.points) {
    if (!p || typeof p !== 'object') return false
    for (const k of ['topic', 'evidence', 'confirmTomorrow', 'invalidate']) {
      if (typeof p[k] !== 'string' || !p[k].trim()) return false
    }
    if (!STRUCTURES.has(p.structure)) return false
  }
  if (parsed.watch != null && !Array.isArray(parsed.watch)) return false
  for (const w of parsed.watch || []) {
    if (!w || typeof w.name !== 'string' || !w.name.trim()) return false
  }
  return typeof parsed.summary === 'string' && parsed.summary.trim().length > 0
}

/** 数字提取：负号、小数；供证据溯源比对 */
function numsOf(text) {
  return String(text || '').match(/-?\d+(?:\.\d+)?/g) || []
}

/**
 * 确定性核验（§7.5C）：返回 {points, watch, summary, violations}
 * 违规条目直接丢弃（不再重试重写由调用方控制）。
 */
export function checkOutput(parsed, allowedTopics, watchPool, inputJson) {
  // 数字溯源用完整数值集合比对（子串匹配会把 "9" 匹配到 "68.9" 里）
  const inputNums = new Set(numsOf(String(inputJson || '').replace(/,/g, '')))
  const violations = []
  const points = []
  for (const p of parsed.points || []) {
    const blob = [p.topic, p.evidence, p.confirmTomorrow, p.invalidate].join('\n')
    const reasons = []
    if (FORBIDDEN.test(blob)) reasons.push('含方向性措辞')
    if (!allowedTopics.has(String(p.topic || '').trim())) reasons.push('主题不在输入中')
    const evText = String(p.evidence).replace(/,/g, '')
    const evNums = numsOf(evText)
    if (evNums.length && !evNums.every((n) => inputNums.has(n))) reasons.push('证据数字无法溯源')
    if (points.length < 5 && !reasons.length) points.push(p)
    else if (reasons.length) violations.push({ topic: p.topic, reasons })
  }
  const watch = []
  for (const w of (parsed.watch || []).slice(0, 5)) {
    if (watchPool.has(String(w.name).trim())) watch.push({ name: String(w.name).trim(), why: String(w.why || '').slice(0, 80) })
  }
  return { points, watch, summary: String(parsed.summary || '').trim(), violations }
}

/** 组装 LLM 输入：规则层指标 + 日报摘要（唯一信息来源） */
export function buildMessages(indicators, digest) {
  const inputJson = JSON.stringify({ indicators, digest })
  return {
    messages: [
      { role: 'system', content: SYSTEM },
      { role: 'user', content: '当日客观数据如下（JSON）：\n' + inputJson + '\n\n请按 system 约束输出「明日看点」JSON。' },
    ],
    inputJson,
  }
}

/**
 * 运行明日看点归纳
 * @param {object} env
 * @param {{indicators:Array, watchPool:Set, digest:object}} input
 * @param {string} date YYYY-MM-DD（日志 eventKey 用）
 * @returns {Promise<{points:Array, watch:Array, summary:string, model:string, usage:object, validated:boolean, fallback:boolean, violations:Array}>}
 */
export async function runOutlook(env, input, date) {
  const { indicators, watchPool, digest } = input
  const { messages, inputJson } = buildMessages(indicators, digest)
  const topics = allowedTopics(indicators, digest)
  const timeoutMs = Math.max(30, Number(env.REPORT_OUTLOOK_TIMEOUT) || 90) * 1000
  const opt = {
    deadline: Date.now() + timeoutMs,
    // 思考型模型（glm-5.3）的 reasoning 计入 completion，4096 会被思考占满导致 finish=length
    maxTokens: 8192,
    logContext: { eventKey: 'report:' + date, sessionName: '收盘日报 ' + String(date || '').slice(5) },
  }
  const meta = { stage: 'report_outlook' }

  const validate = (p) => validateSchema(p)
  try {
    let parsed = null
    let model = ''
    let usage = {}
    try {
      const res = await chatJson(messages, env, validate, null, meta, opt)
      parsed = res.parsed
      model = res.model
    } catch (err) {
      console.log('[report:outlook] LLM 失败，用规则版:', String(err.message || err).slice(0, 200))
      return { ...ruleFallback(indicators, watchPool), model: '', usage, validated: false, violations: [], llmError: String((err && err.message) || err).slice(0, 200) }
    }

    let checked = checkOutput(parsed, topics, watchPool, inputJson)
    let validated = checked.points.length >= 2 && checked.violations.length === 0

    // 违规或条目不足：带反馈重写一次
    if (!validated) {
      const feedback = checked.violations.length
        ? '上一轮输出存在以下问题，请修正后重新输出完整 JSON：' +
          checked.violations.map((v) => `「${v.topic}」${v.reasons.join('、')}`).join('；') +
          '。数字必须逐字来自输入，禁止任何方向性措辞。'
        : '上一轮有效条目不足 2 条，请放宽到只引用输入中确有的数据，重新输出完整 JSON。'
      try {
        const res2 = await chatJson(
          [...messages, { role: 'assistant', content: JSON.stringify(parsed) }, { role: 'user', content: feedback }],
          env, validate, null, meta, { ...opt, deadline: Date.now() + timeoutMs },
        )
        const checked2 = checkOutput(res2.parsed, topics, watchPool, inputJson)
        if (checked2.points.length > checked.points.length) checked = checked2
        model = res2.model || model
      } catch { /* 保留第一轮结果 */ }
      validated = checked.points.length >= 2
    }

    if (!validated) {
      return { ...ruleFallback(indicators, watchPool), model, usage, validated: false, violations: checked.violations }
    }
    return {
      points: checked.points.slice(0, 5),
      watch: checked.watch,
      summary: checked.summary,
      model,
      usage,
      validated: true,
      fallback: false,
      violations: checked.violations,
    }
  } catch (err) {
    return { ...ruleFallback(indicators, watchPool), model: '', usage: {}, validated: false, fallback: true, violations: [], llmError: String((err && err.message) || err).slice(0, 200) }
  }
}
