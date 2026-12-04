function ratio(numerator, denominator) {
  return denominator ? numerator / denominator : 1
}

function collectText(value, out = []) {
  if (typeof value === 'string') out.push(value)
  else if (Array.isArray(value)) value.forEach((item) => collectText(item, out))
  else if (value && typeof value === 'object') Object.values(value).forEach((item) => collectText(item, out))
  return out
}

function boardTargets(result) {
  return (Array.isArray(result && result.boards) ? result.boards : []).filter((item) => item && typeof item === 'object')
}

function nonEmpty(value) {
  return typeof value === 'string' && value.trim().length > 0
}

export function validateAnalysisResult(result) {
  const errors = []
  if (!result || typeof result !== 'object' || Array.isArray(result)) return { valid: false, errors: ['结果不是 JSON 对象'] }
  if (!result.event || typeof result.event !== 'object') errors.push('缺少 event 对象')
  if (!nonEmpty(result.theme)) errors.push('theme 必须是非空字符串')
  if (!nonEmpty(result.conclusion)) errors.push('conclusion 必须是非空字符串')
  if (!result.logicLayer || typeof result.logicLayer !== 'object' || !nonEmpty(result.logicLayer.narrative)) {
    errors.push('logicLayer.narrative 必须是非空字符串')
  }
  if (!nonEmpty(result.logicEssence)) errors.push('logicEssence 必须是非空字符串')
  const order = result.investmentOrder
  if (!order || typeof order !== 'object' || !nonEmpty(order.demand) || !nonEmpty(order.transmission) || !nonEmpty(order.selection)) {
    errors.push('investmentOrder 必须包含 demand/transmission/selection')
  }
  const targets = Array.isArray(result.coreTargets) ? result.coreTargets : null
  if (!targets || targets.length < 1 || targets.length > 5) errors.push('coreTargets 必须包含 1-5 个标的')
  for (const target of targets || []) {
    if (!nonEmpty(target && target.name)) errors.push('coreTargets.name 必须是非空字符串')
    if (!nonEmpty(target && target.title)) errors.push('coreTargets.title 必须是非空字符串')
    if (!nonEmpty(target && target.mainBusiness)) errors.push('coreTargets.mainBusiness 必须是非空字符串')
    if (!Array.isArray(target && target.coreLogic) || !target.coreLogic.some(nonEmpty)) errors.push('coreTargets.coreLogic 必须是非空数组')
    const link = target && target.eventLinkage
    if (!link || typeof link !== 'object' || !nonEmpty(link.relation) || !nonEmpty(link.catalyst) || !nonEmpty(link.evidence)) {
      errors.push('coreTargets.eventLinkage 必须包含 relation/catalyst/evidence')
    } else {
      if (!['直接提及', '直接业务关联', '产业链传导', '情绪联想', '无可靠关联'].includes(link.relationType)) errors.push('coreTargets.eventLinkage.relationType 无效')
      if (!['强', '中', '弱'].includes(link.strength)) errors.push('coreTargets.eventLinkage.strength 无效')
    }
    if (!['利好', '利空', '中性'].includes(target && target.direction)) errors.push('coreTargets.direction 无效')
    if (![1, 3, 5, 10].includes(Number(target && target.horizonDays))) errors.push('coreTargets.horizonDays 无效')
    if (!nonEmpty(target && target.invalidIf)) errors.push('coreTargets.invalidIf 必须是非空字符串')
  }
  const boards = Array.isArray(result.boards) ? result.boards : null
  if (!boards || boards.length < 3 || boards.length > 8) errors.push('boards 必须为 3-8 个')
  for (const item of boards || []) {
    if (!nonEmpty(item && item.board)) errors.push('boards 存在空 board')
    if (!['利好', '利空'].includes(item && item.direction)) errors.push('boards.direction 无效')
  }
  if (!Array.isArray(result.mentionedStocks)) errors.push('mentionedStocks 必须是数组')
  const dynamic = result.dynamicAssessment
  if (!dynamic || typeof dynamic !== 'object' || !nonEmpty(dynamic.stage) || !nonEmpty(dynamic.verdict)) {
    errors.push('dynamicAssessment 必须包含 stage/verdict')
  }
  if (typeof result.confidence !== 'number' || result.confidence < 0 || result.confidence > 1) errors.push('confidence 必须是 0-1 数字')
  if (result.sentiment !== null && result.sentiment !== undefined) {
    const heat = result.sentiment.heatLevel
    if (heat !== null && (typeof heat !== 'number' || heat < 0 || heat > 100)) errors.push('sentiment.heatLevel 必须是 0-100 数字或 null')
  }
  return { valid: errors.length === 0, errors }
}

export function evaluateAnalysisResult(testCase, result, options = {}) {
  const schema = validateAnalysisResult(result)
  const expected = testCase.expected || {}
  const classificationCorrect = !!result && result.event && result.event.type === expected.type
  const actualCodes = new Set((Array.isArray(result && result.mentionedStocks) ? result.mentionedStocks : []).map((s) => String(s.code || '')).filter(Boolean))
  const expectedCodes = new Set(expected.mentionedCodes || [])
  const mentionedTp = [...expectedCodes].filter((code) => actualCodes.has(code)).length
  const mentionedPrecision = ratio(mentionedTp, actualCodes.size)
  const mentionedRecall = ratio(mentionedTp, expectedCodes.size)
  const mentionedF1 = ratio(2 * mentionedPrecision * mentionedRecall, mentionedPrecision + mentionedRecall)

  const expectedDirections = expected.directions || []
  const actualTargets = boardTargets(result)
  let directionHits = 0
  let directionComparable = 0
  for (const item of expectedDirections) {
    const actual = actualTargets.find((t) => t && t.board === item.board)
    if (!actual) continue
    directionComparable++
    if (actual.direction === item.direction) directionHits++
  }
  const directionAccuracy = expectedDirections.length ? (directionComparable ? ratio(directionHits, directionComparable) : 0) : null

  const availableRefs = new Set(((options.sourceLegend || (result && result.sourceLegend)) || []).map((s) => s.ref))
  const citedRefs = new Set()
  for (const text of collectText(result)) {
    for (const match of text.matchAll(/\[(H|T|P|W\d+)\]/g)) citedRefs.add(match[1])
  }
  const invalidRefs = [...citedRefs].filter((ref) => !availableRefs.has(ref))
  const citationValidity = ratio(citedRefs.size - invalidRefs.length, citedRefs.size)

  const metrics = {
    schemaValid: schema.valid ? 1 : 0,
    classificationAccuracy: classificationCorrect ? 1 : 0,
    mentionedPrecision,
    mentionedRecall,
    mentionedF1,
    directionAccuracy,
    citationValidity,
  }
  const weighted = [
    [metrics.schemaValid, 0.1],
    [metrics.classificationAccuracy, 0.2],
    [metrics.mentionedF1, 0.25],
    [directionAccuracy, 0.25],
    [metrics.citationValidity, 0.2],
  ].filter(([value]) => value !== null)
  const score = weighted.reduce((sum, [value, weight]) => sum + value * weight, 0) / weighted.reduce((sum, [, weight]) => sum + weight, 0)
  return {
    caseId: testCase.id,
    metrics,
    score: Number(score.toFixed(4)),
    schemaErrors: schema.errors,
    invalidRefs,
    expectedDirectionsFound: directionComparable,
    trace: result && result.trace ? {
      durationMs: result.trace.durationMs,
      llmCalls: result.trace.totals && result.trace.totals.llmCalls,
      toolCalls: result.trace.totals && result.trace.totals.toolCalls,
      toolErrors: result.trace.totals && result.trace.totals.toolErrors,
    } : null,
  }
}

export function summarizeEvaluations(evaluations) {
  const names = ['schemaValid', 'classificationAccuracy', 'mentionedPrecision', 'mentionedRecall', 'mentionedF1', 'directionAccuracy', 'citationValidity']
  const averages = {}
  for (const name of names) {
    const values = evaluations.map((item) => item.metrics[name]).filter((value) => value !== null)
    averages[name] = values.length ? Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(4)) : null
  }
  return {
    caseCount: evaluations.length,
    averageScore: evaluations.length ? Number((evaluations.reduce((sum, item) => sum + item.score, 0) / evaluations.length).toFixed(4)) : 0,
    averages,
    cases: evaluations,
  }
}
