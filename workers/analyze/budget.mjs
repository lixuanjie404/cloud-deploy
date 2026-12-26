export function analysisTaskTimeoutMs(env) {
  const raw = env.ANALYSIS_TASK_TIMEOUT
  if (raw === undefined || raw === null || raw === '') return 0
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.min(1800000, Math.max(180000, value))
}

export function taskDeadlineError() {
  const err = new Error('任务剩余时间不足，已停止后续调用')
  err.code = 'TASK_DEADLINE'
  return err
}

export function ensureTimeBudget(deadline, reserveMs = 0) {
  if (!deadline || !Number.isFinite(Number(deadline))) return Infinity
  const remaining = Number(deadline) - Date.now()
  if (remaining <= reserveMs) throw taskDeadlineError()
  return remaining
}

export function createRequestSignal(timeoutMs, parentSignal) {
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, Math.max(1, Number(timeoutMs) || 1))
  const onAbort = () => controller.abort()
  if (parentSignal) {
    if (parentSignal.aborted) onAbort()
    else parentSignal.addEventListener('abort', onAbort, { once: true })
  }
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    cleanup: () => {
      clearTimeout(timer)
      if (parentSignal) parentSignal.removeEventListener('abort', onAbort)
    },
  }
}
