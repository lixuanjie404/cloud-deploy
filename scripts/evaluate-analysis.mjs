import { readFile, writeFile, mkdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { evaluateAnalysisResult, summarizeEvaluations } from '../workers/analyze/quality.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function usage() {
  console.log('用法: node scripts/evaluate-analysis.mjs <results.json> [--output report.json] [--min-score 0.8]')
  console.log('results.json 格式: {"results":[{"caseId":"policy-export-control","result":{...}}]}')
}

const args = process.argv.slice(2)
if (!args[0] || args.includes('--help') || args.includes('-h')) {
  usage()
  process.exit(args.includes('--help') || args.includes('-h') ? 0 : 1)
}
const inputPath = path.resolve(args[0])
const outputIndex = args.indexOf('--output')
const outputPath = outputIndex >= 0 && args[outputIndex + 1] ? path.resolve(args[outputIndex + 1]) : null
const minIndex = args.indexOf('--min-score')
const minScore = minIndex >= 0 ? Number(args[minIndex + 1]) : null

const fixture = JSON.parse(await readFile(path.join(root, 'tests/fixtures/analysis-baseline.json'), 'utf8'))
const input = JSON.parse(await readFile(inputPath, 'utf8'))
const results = Array.isArray(input) ? input : input.results
if (!Array.isArray(results)) throw new Error('输入必须是结果数组，或包含 results 数组的对象')

const byId = new Map()
for (const item of results) {
  if (!item || !item.caseId) throw new Error('每条结果必须包含 caseId')
  if (byId.has(item.caseId)) throw new Error('caseId 重复: ' + item.caseId)
  byId.set(item.caseId, item)
}
const missing = fixture.cases.map((item) => item.id).filter((id) => !byId.has(id))
const unknown = [...byId.keys()].filter((id) => !fixture.cases.some((item) => item.id === id))
if (missing.length || unknown.length) throw new Error(`基线用例不完整；缺少=${missing.join(',') || '无'}；未知=${unknown.join(',') || '无'}`)

const evaluations = fixture.cases.map((testCase) => evaluateAnalysisResult(testCase, byId.get(testCase.id).result))
const report = { generatedAt: new Date().toISOString(), ...summarizeEvaluations(evaluations) }
const text = JSON.stringify(report, null, 2)
console.log(text)
if (outputPath) {
  await mkdir(path.dirname(outputPath), { recursive: true })
  await writeFile(outputPath, text + '\n', 'utf8')
}
if (minScore !== null && (!Number.isFinite(minScore) || report.averageScore < minScore)) {
  console.error(`质量门槛未达到: ${report.averageScore} < ${minScore}`)
  process.exitCode = 1
}
