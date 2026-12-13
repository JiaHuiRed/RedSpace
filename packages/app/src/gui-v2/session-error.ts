import { retry } from "@redcode-ai/core/util/retry"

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

// Only failed reads are eligible. Aborts and rejected writes require no automatic replay.
export function retryableRead(error: unknown) {
  const status = responseStatus(error)
  if (status !== undefined) return status === 408 || (status >= 500 && status < 600)
  return error instanceof TypeError || (error instanceof Error && error.name === "TimeoutError")
}

// 只有建连补拉重试。首次读取、显式操作和停止确认轮询仍沿用各自的策略。
export function readOnConnect<T>(signal: AbortSignal, reconnect: boolean, read: () => Promise<T>) {
  if (!reconnect) return read()
  return retry(
    () => {
      signal.throwIfAborted()
      return read()
    },
    { retryIf: (error) => !signal.aborted && retryableRead(error) },
  )
}
