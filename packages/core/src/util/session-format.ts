// 终端侧栏和上下文趋势条只有几列，紧凑值不随语言切成万、亿；明细仍显示原数。
export function compactTokens(n: number) {
  if (n >= 999_500) {
    const m = n / 1_000_000
    return `${m >= 10 ? Math.round(m) : Math.round(m * 10) / 10}M`
  }
  if (n >= 1_000) {
    const k = n / 1_000
    return `${k >= 100 ? Math.round(k) : Math.round(k * 10) / 10}k`
  }
  return String(n)
}

export function formatMs(ms: number) {
  return ms >= 1000 ? `${Math.round(ms / 100) / 10}s` : `${Math.round(ms)}ms`
}

export function formatElapsed(ms: number) {
  if (ms < 59_950) return formatMs(ms)
  // 先舍入总秒数再拆分，避免 119.6 秒显示成 1m 60s。
  const seconds = Math.round(ms / 1000)
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}
