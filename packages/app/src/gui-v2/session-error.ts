// SDK 响应可能以 Error 或普通对象传递。网络中断和超时没有可判定的 HTTP 状态。
export function responseStatus(error: unknown) {
  if (!error || typeof error !== "object" || !("cause" in error)) return
  const cause = error.cause
  if (!cause || typeof cause !== "object" || !("status" in cause)) return
  return typeof cause.status === "number" ? cause.status : undefined
}

export function errorDetail(error: unknown) {
  if (typeof error === "string") return error.trim() || undefined
  if (!error || typeof error !== "object") return
  const data = "data" in error ? error.data : undefined
  if (data && typeof data === "object" && "message" in data && typeof data.message === "string") {
    const message = data.message.trim()
    if (message) return message
  }
  if ("message" in error && typeof error.message === "string" && error.message.trim()) return error.message.trim()
  if ("name" in error && typeof error.name === "string" && error.name.trim()) return error.name
  return
}
