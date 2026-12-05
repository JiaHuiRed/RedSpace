import { isAbsolute } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import type { WeixinChatTarget } from "@redcode-ai/app/weixin-chat"
type Fetch = typeof globalThis.fetch
type Sidecar = { url: string; username: string; password: string }
type Call = (target: WeixinChatTarget, path: string, init: RequestInit, signal: AbortSignal, timeoutMs: number, query?: Array<[string, string]>) => Promise<Response>
type Stored = { info: Record<string, unknown>; parts: unknown[] }
const CONTROL_TIMEOUT_MS = 10_000
const SUBMIT_TIMEOUT_MS = 30_000
const ACK_TIMEOUT_MS = 15_000
const REPLY_TIMEOUT_MS = 120_000
const POLL_MS = 500
const PAGE_SIZE = 100
const MAX_PAGES = 20
/**
 * The transport owns the globally scoped deterministic `messageID`. A matching id in another
 * chat is not this chat's message; every read below is scoped to `target.sessionID`.
 */
export function createWeixinSession(sidecar: Sidecar, request: Fetch = globalThis.fetch) {
  const origin = loopbackOrigin(sidecar.url)
  const authorization = `Basic ${Buffer.from(`${sidecar.username}:${sidecar.password}`, "utf8").toString("base64")}`
  const call: Call = async (target, path, init, signal, timeoutMs, query = []) => {
    const url = new URL(path, origin)
    url.search = [["directory", target.directory], ...query]
      .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
      .join("&")
    try {
      return await request(url, {
        ...init,
        headers: {
          authorization,
          accept: "application/json",
          ...(init.body === undefined ? {} : { "content-type": "application/json" }),
        },
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
      })
    } catch {
      stop(signal)
      throw new Error("WeChat sidecar request failed")
    }
  }
  return {
    verify: async (target: WeixinChatTarget, signal: AbortSignal) => {
      assertTarget(target)
      await liveSession(call, target, signal)
    },
    reply: async (target: WeixinChatTarget, messageID: string, text: string, signal: AbortSignal) => {
      assertTarget(target)
      const deadline = Date.now() + REPLY_TIMEOUT_MS
      await liveSession(call, target, signal)
      let local = await readMessage(call, target, messageID, signal)
      if (!local) {
        const submission = await prompt(call, target, messageID, text, signal)
        if (submission === "rejected") throw new Error("WeChat message could not be submitted")
        const ack = Date.now() + ACK_TIMEOUT_MS
        while (!local) {
          local = await readMessage(call, target, messageID, signal)
          if (local || Date.now() >= ack) break
          await pause(Math.min(POLL_MS, ack - Date.now()), signal)
        }
        if (!local) throw new Error("WeChat message could not be submitted")
      }
      assertLocal(local, messageID, text)
      const answer = await waitReply(call, target, messageID, deadline, signal)
      await liveSession(call, target, signal)
      stop(signal)
      return answer
    },
  }
}
function loopbackOrigin(value: string) {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error("WeChat sidecar must be a loopback HTTP endpoint")
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || !["127.0.0.1", "localhost", "::1", "[::1]"].includes(url.hostname.toLowerCase()))
    throw new Error("WeChat sidecar must be a loopback HTTP endpoint")
  return url.origin
}
/** External renderer input: check the path and ids once before any sidecar call. */
function assertTarget(target: WeixinChatTarget) {
  if (!target || typeof target !== "object" || typeof target.directory !== "string" || !isAbsolute(target.directory) || target.directory.includes("\0")) throw new Error("WeChat chat target directory must be an absolute path")
  if (!/^ses_[A-Za-z0-9_-]{1,128}$/.test(target.sessionID)) throw new Error("WeChat chat target session id is invalid")
  if (typeof target.companionID !== "string" || target.companionID.length === 0) throw new Error("WeChat chat target companion id is invalid")
}
async function liveSession(call: Call, target: WeixinChatTarget, signal: AbortSignal) {
  stop(signal)
  const response = await call(target, `/session/${encodeURIComponent(target.sessionID)}`, {}, signal, CONTROL_TIMEOUT_MS)
  if (!response.ok) {
    await discard(response)
    throw new Error("WeChat chat target could not be verified")
  }
  const session = await response.json().catch(() => undefined)
  if (
    !isRecord(session) ||
    session.id !== target.sessionID ||
    session.directory !== target.directory ||
    session.mode !== "chat" ||
    session.companionID !== target.companionID ||
    (session.parentID !== undefined && session.parentID !== null) ||
    (session.revert !== undefined && session.revert !== null) ||
    !isRecord(session.time) ||
    (session.time.archived !== undefined && session.time.archived !== null)
  )
    throw new Error("WeChat chat target could not be verified")
}
/** Queue instead of steer: another desktop turn keeps its own delivery order. */
async function prompt(call: Call, target: WeixinChatTarget, messageID: string, text: string, signal: AbortSignal): Promise<"accepted" | "ambiguous" | "rejected"> {
  let response: Response
  try {
    response = await call(target, `/session/${encodeURIComponent(target.sessionID)}/prompt_async`, {
      method: "POST",
      body: JSON.stringify({ messageID, delivery: "queue", parts: [{ type: "text", text }] }),
    }, signal, SUBMIT_TIMEOUT_MS)
  } catch {
    stop(signal)
    return "ambiguous"
  }
  await discard(response)
  if (response.ok) return "accepted"
  return [400, 401, 403, 404].includes(response.status) ? "rejected" : "ambiguous"
}
async function readMessage(call: Call, target: WeixinChatTarget, messageID: string, signal: AbortSignal): Promise<Stored | undefined> {
  const response = await call(target, `/session/${encodeURIComponent(target.sessionID)}/message/${encodeURIComponent(messageID)}`, {}, signal, CONTROL_TIMEOUT_MS, [
    ["view", "display"],
    ["attachments", "reference"],
  ])
  if (response.status === 404) {
    await discard(response)
    return undefined
  }
  if (!response.ok) {
    await discard(response)
    throw new Error("WeChat message could not be read")
  }
  const message = await response.json().catch(() => undefined)
  if (!isRecord(message) || !isRecord(message.info) || !Array.isArray(message.parts)) throw new Error("WeChat message could not be read")
  if (message.info.id !== messageID || message.info.sessionID !== target.sessionID) throw new Error("WeChat message could not be read")
  return { info: message.info, parts: message.parts }
}
function assertLocal(message: Stored, messageID: string, text: string) {
  if (message.info.role !== "user" || message.info.id !== messageID) throw new Error("WeChat message id conflicts with an existing message")
  if (visibleText(message.parts) !== text) throw new Error("WeChat message id conflicts with different message content")
}
async function waitReply(call: Call, target: WeixinChatTarget, messageID: string, deadline: number, signal: AbortSignal): Promise<string | undefined> {
  while (true) {
    stop(signal)
    let cursor = messageID
    let last: unknown
    for (let page = 0; page < MAX_PAGES; page++) {
      const response = await call(target, `/session/${encodeURIComponent(target.sessionID)}/message`, {}, signal, CONTROL_TIMEOUT_MS, [
        ["view", "display"],
        ["attachments", "reference"],
        ["limit", String(PAGE_SIZE)],
        ["after", cursor],
      ])
      if (response.status === 404) {
        await discard(response)
        throw new Error("WeChat chat target is no longer available")
      }
      if (response.status === 400) {
        await discard(response)
        break
      }
      if (!response.ok) {
        await discard(response)
        throw new Error("WeChat reply could not be read")
      }
      const items = await response.json().catch(() => undefined)
      if (!Array.isArray(items)) throw new Error("WeChat reply could not be read")
      for (const item of items)
        if (isRecord(item) && isRecord(item.info) && item.info.role === "assistant" && item.info.sessionID === target.sessionID && item.info.parentID === messageID)
          last = item
      const next = response.headers.get("x-next-cursor")
      if (!next) break
      cursor = next
      if (page === MAX_PAGES - 1) throw new Error("WeChat reply could not be located")
    }
    const terminal = last === undefined ? undefined : terminalReply(last)
    if (terminal) {
      stop(signal)
      return terminal.text
    }
    if (Date.now() >= deadline) {
      const local = await readMessage(call, target, messageID, signal).catch(() => undefined)
      if (local?.info.delivery === "queued" || local?.info.delivery === "pending_steer") throw new Error("The WeChat message is still queued")
      throw new Error("WeChat reply timed out")
    }
    await pause(POLL_MS, signal)
  }
}
/** Only a finished, non-summary assistant is terminal. Errors end a turn without text. */
function terminalReply(value: unknown): { text: string | undefined } | undefined {
  if (!isRecord(value) || !isRecord(value.info) || !Array.isArray(value.parts)) return undefined
  const info = value.info
  if (info.role !== "assistant" || info.summary === true) return undefined
  if (info.error !== undefined) return { text: undefined }
  if (info.finish !== "stop" || !isRecord(info.time) || typeof info.time.completed !== "number") return undefined
  return { text: visibleText(value.parts) }
}
function visibleText(parts: unknown[]) {
  const text = parts.flatMap((part) => {
    if (!isRecord(part) || part.type !== "text" || typeof part.text !== "string") return []
    if (part.synthetic === true || part.ignored === true) return []
    return part.text.trim().length > 0 ? [part.text] : []
  }).join("\n")
  return text.trim().length > 0 ? text : undefined
}
const pause = (ms: number, signal: AbortSignal) => delay(ms, undefined, { signal }).catch(() => stop(signal))
function stop(signal: AbortSignal) {
  if (!signal.aborted) return
  const error = new Error("WeChat session request was stopped")
  error.name = "AbortError"
  throw error
}
const discard = async (response: Response) => { await response.body?.cancel().catch(() => {}) }
function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value) }
