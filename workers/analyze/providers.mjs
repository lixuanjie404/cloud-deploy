/**
 * LLM 通道「能力特性」模板库
 *
 * 服务端链由 env.LLM_CHAIN 定义（逗号分隔的通道 ID，顺序即优先级）。
 * 每个通道的 base / keyEnv / models **全部来自配置**（LLM_<ID>_BASE / _KEY_ENV / _MODELS），
 * 本文件只提供无法用简单字符串表达的能力特性：
 *   extraBody    通道专有请求体（如 thinking / max_tokens），原样合并进 body
 *   headers      自定义请求头，值里的 {timestamp} 每次请求替换为秒级 Unix 时间戳
 *   minimalBody  只发 model/messages/stream（知乎直答只保证这三字段）
 *   noTools      跳过工具循环，按纯推演处理
 *
 * 未定义的 ID 使用空能力特性（纯 OpenAI 兼容通道）。
 * 注意：moma 的 thinking 保持 enabled，不得关闭（推理质量优先）。
 */

export const PROVIDER_TEMPLATES = {
  // 移动云：深度思考通道，thinking 必须保持 enabled
  moma: {
    extraBody: { max_tokens: 16384, thinking: { type: 'enabled', budget_tokens: 4096 } },
  },

  // Groq：默认快通道（Preview 模型可能下线，稳定替代 openai/gpt-oss-120b）
  groq: {},

  // OpenRouter：兜底免费模型
  openrouter: {},

  // 知乎直答：自定义鉴权头 + 精简请求体 + 无工具循环
  zhida: {
    headers: { 'X-Request-Timestamp': '{timestamp}' },
    minimalBody: true,
    noTools: true,
  },
}

/** 解析 LLM_CHAIN：逗号/空格分隔的通道 ID，去空去重，只保留已定义的模板 */
export function parseChain(raw) {
  if (!raw) return []
  return String(raw)
    .split(/[,\s]+/)
    .map((s) => s.trim().toLowerCase())
    .filter((s, i, a) => s && Object.prototype.hasOwnProperty.call(PROVIDER_TEMPLATES, s) && a.indexOf(s) === i)
}
