/**
 * 催化卡片渲染（从 catalyst/card.mjs 平移，纯逻辑）
 *
 * 新版按「主题 → 结论 → 逻辑层面/逻辑本质 → 投资顺序 → 核心标的 → 动态评估」六段式输出；
 * 旧缓存结果（只有 layers）仍按原推演链渲染，避免历史任务打开空白。
 */
function renderLegacyLayers(layers) {
  return (layers || []).map((l) => {
    if (Number(l.level) === 3) {
      const boards = (l.boards || []).join('、')
      const criteria = (l.criteria || []).join('；')
      return `  ${l.level}. ${l.name}：${boards}\n     载体标准：${criteria}`
    }
    const targets = (l.targets || []).map((t) =>
      `- ${t.board}（${t.direction}）：${t.logic}${t.onlineSignal ? ' ｜ 网络呼应：' + t.onlineSignal : ''}`).join('\n    ')
    return `  ${l.level}. ${l.name}：\n    ${targets || '- 无明确标的'}`
  }).join('\n')
}

function renderTargets(targets) {
  if (!targets || !targets.length) return '  - 暂无明确核心标的'
  return targets.map((t) => {
    const head = `  - ${t.name}${t.code ? '(' + t.code + ')' : ''}${t.title ? '：' + t.title : ''}`
    const logic = (t.coreLogic || []).length
      ? '\n      核心逻辑：' + t.coreLogic.map((x) => '· ' + x).join(' ')
      : ''
    const business = t.mainBusiness ? '\n      主营业务：' + t.mainBusiness : ''
    const predict = t.direction
      ? '\n      方向预判：' + t.direction + '（' + (Number(t.horizonDays) || 5) + '日窗口）' +
        (t.invalidIf ? '\n      证伪条件：' + t.invalidIf : '')
      : ''
    const link = t.eventLinkage || {}
    const linkage = link.relation
      ? '\n      事件关联（' + (link.relationType || '未分类') + '·' + (link.strength || '弱') + '）：' + link.relation +
        (link.catalyst ? '\n      消息催化：' + link.catalyst : '') +
        (link.evidence ? '\n      关联依据：' + link.evidence : '')
      : ''
    return head + logic + business + predict + linkage
  }).join('\n')
}

function renderNewCard(result, ev, date) {
  const order = result.investmentOrder || {}
  const dynamic = result.dynamicAssessment || {}
  const risks = Array.isArray(dynamic.risks) ? dynamic.risks : (dynamic.risks ? [String(dynamic.risks)] : [])
  const logic = result.logicLayer || {}
  const confidence = typeof result.confidence === 'number' ? result.confidence.toFixed(2) : 'n/a'
  return [
    '【催化卡】' + (result.theme || ev.summary || '未命名主题'),
    `类型：${ev.type || '未知'} ｜ 时间：${date} ｜ 置信度：${confidence}`,
    `结论：${result.conclusion || ev.summary || '未给出'}`,
    '',
    '逻辑层面：',
    logic.narrative ? '  ' + logic.narrative : '  - 未给出',
    logic.capital ? '  资金层面：' + logic.capital : '',
    '',
    '逻辑本质：' + (result.logicEssence || '未给出'),
    '',
    '投资顺序：',
    '  需求本质：' + (order.demand || '未给出'),
    '  传导顺序：' + (order.transmission || '未给出'),
    '  选股思路：' + (order.selection || '未给出'),
    '',
    '核心标的：',
    renderTargets(result.coreTargets),
    '',
    '动态评估：',
    '  阶段：' + (dynamic.stage || '未给出'),
    dynamic.verification ? '  验证：' + dynamic.verification : '',
    risks.length ? '  风险：' + risks.join('；') : '',
    dynamic.verdict ? '  综合：' + dynamic.verdict : '',
  ].filter((x) => x !== '').join('\n')
}

export function renderCard({ event, result, candidates, sourceLegend, date }) {
  const ev = result.event || {}
  const isNew = !!(result.theme || result.logicLayer || result.investmentOrder || (result.coreTargets || []).length)
  const pickText = candidates.length
    ? candidates.slice(0, 8).map((s) =>
      `  - ${s.name}(${s.code}) · ${s.board} · ${s.status} · ${s.reason} · 涨幅${s.chg}%`).join('\n')
    : '  - 暂无满足条件的标的（或接口未返回）'
  const stocks = result.mentionedStocks || []
  const stockText = stocks.length
    ? stocks.map((s) =>
      `  - ${s.name}${s.code ? '(' + s.code + ')' : ''}${s.context ? '：' + s.context : ''}`).join('\n')
    : '  - 原文未明确提及公司'
  // 网络情绪块（轮 A）：无数据时不占行
  const s = result.sentiment || null
  const sentimentText = s && (s.heatLevel != null || s.bias || s.momentum)
    ? [
        '网络情绪：' + [
          s.heatLevel != null ? '热度 ' + s.heatLevel : '',
          s.bias ? '倾向 ' + s.bias : '',
          s.momentum || '',
        ].filter(Boolean).join(' ｜'),
        (s.keyPosts || []).length ? '  · 话题：' + s.keyPosts.slice(0, 5).join('、') : '',
        s.evidence ? '  · 依据：' + s.evidence : '',
      ].filter(Boolean).join('\n')
    : ''
  // 来源角标图例：与响应内 [H]/[T]/[P]/[W#] 对应
  const legend = Array.isArray(sourceLegend) ? sourceLegend : []
  const legendText = legend.length
    ? '来源角标：' + legend.map((item) => `[${item.ref}] ${item.label}`).join(' ｜ ')
    : ''
  const confidence = typeof result.confidence === 'number' ? result.confidence.toFixed(2) : 'n/a'
  const dynamic = result.dynamicAssessment || {}
  const risks = Array.isArray(dynamic.risks) ? dynamic.risks : (dynamic.risks ? [String(dynamic.risks)] : [])

  const head = isNew
    ? renderNewCard(result, ev, date)
    : [
        '【催化卡】' + (ev.summary || event.title || '未命名事件'),
        `类型：${ev.type || '未知'} ｜ 时间：${date} ｜ 置信度：${confidence}`,
        '',
        '推演链：',
        renderLegacyLayers(result.layers),
        '',
        `逻辑削弱条件：${result.falsifier || '未给出'}`,
      ].join('\n')

  return [
    head,
    `来源：${event.source || '未知'}${event.url ? ` ｜ ${event.url}` : ''}`,
    '',
    sentimentText,
    '',
    '文中提到的公司：',
    stockText,
    '',
    isNew && risks.length ? '逻辑削弱条件：' + risks.join('；') : '',
    '',
    '候选标的（按确认状态排序）：',
    pickText,
    '',
    legendText,
    '',
    '> 仅为题材逻辑推演与关注清单，非买卖建议；请自行核实并注意风险。',
  ].filter((x) => x !== '').join('\n')
}
