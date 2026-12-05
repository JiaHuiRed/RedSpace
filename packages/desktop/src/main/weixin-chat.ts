import { createHash, randomBytes, randomUUID } from "node:crypto"
import { setTimeout as pauseFor } from "node:timers/promises"
import type { WeixinChatBridge, WeixinChatStatus, WeixinChatTarget } from "@redcode-ai/app/weixin-chat"

// Pinned first-party protocol: Tencent/openclaw-weixin@ffc7ae16 (package 3.0.0-beta-1).
const API = "https://ilinkai.weixin.qq.com"
const VERSION = "3.0.0-beta-1"
const CLIENT_VERSION = String(0x00030000)
const APP_ID = "bot"
const BOT_AGENT = "RedSpace"
const QR_TIMEOUT = 15_000
const QR_POLL_TIMEOUT = 40_000
const SEND_TIMEOUT = 15_000
const LONG_POLL = 35_000
const MAX_FAILURES = 5
const MAX_REFRESHES = 3
const MAX_SEEN = 512
const MAX_TEXT_BYTES = 16 * 1024
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024
const TICK = 100
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
const OFFICIAL_HOST = (hostname: string) =>
  hostname === "weixin.qq.com" || hostname.endsWith(".weixin.qq.com")

type Reason = NonNullable<Extract<WeixinChatStatus, { id: string }>["reason"]>
type Active = Extract<WeixinChatStatus, { id: string }>
export type WeixinChatDeps = {
  verify: (target: WeixinChatTarget, signal: AbortSignal) => Promise<void>
  reply: (target: WeixinChatTarget, messageID: string, text: string, signal: AbortSignal) => Promise<string | undefined>
  fetch?: typeof globalThis.fetch
}
export type WeixinChat = WeixinChatBridge & { dispose(): void }

type Credentials = {
  token: string
  scanner: string
  account: string
  origin: string
  binding: string
  after: number
}
type Attempt = {
  id: string
  target: WeixinChatTarget
  abort: AbortController
  qr?: string
  pin?: string
  wake?: () => void
  refreshes: number
}

class Stop extends Error {}
class Timeout extends Error {}
class HttpError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`)
  }
}
class Failure extends Error {
  constructor(readonly reason: Reason) {
    super(reason)
  }
}

export function createWeixinChat(deps: WeixinChatDeps): WeixinChat {
  const doFetch = deps.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init))
  const seen = new Map<string, true>()
  let current: Attempt | undefined
  let status: WeixinChatStatus = { phase: "idle" }
  let disposed = false

  const active = (a: Attempt) => !disposed && current === a && !a.abort.signal.aborted
  const snapshot = () => ("id" in status ? { ...status, target: { ...status.target } } : ({ phase: "idle" } as const))
  const publish = (a: Attempt, phase: Active["phase"], reason?: Reason) => {
    if (!active(a)) return
    const next: Active = { id: a.id, target: { ...a.target }, phase }
    if ((phase === "qr" || phase === "scanned" || phase === "pin") && a.qr) next.qr = a.qr
    if (reason) next.reason = reason
    status = next
  }
  const fail = (a: Attempt, reason: Reason) => {
    if (active(a)) status = { id: a.id, target: { ...a.target }, phase: "error", reason }
  }
  const remember = (key: string) => {
    if (seen.has(key)) return false
    seen.set(key, true)
    while (seen.size > MAX_SEEN) seen.delete(seen.keys().next().value!)
    return true
  }
  const wait = async (a: Attempt, ms: number) => {
    try {
      await pauseFor(ms, undefined, { signal: a.abort.signal })
    } catch {
      throw new Stop()
    }
  }

  async function request(a: Attempt, url: string, init: RequestInit, timeout: number, parse: (raw: string) => unknown = JSON.parse) {
    try {
      const response = await doFetch(url, {
        ...init,
        redirect: "error",
        signal: AbortSignal.any([a.abort.signal, AbortSignal.timeout(timeout)]),
      })
      const raw = await readCapped(response)
      if (a.abort.signal.aborted) throw new Stop()
      if (!response.ok) throw new HttpError(response.status)
      try {
        return parse(raw)
      } catch {
        throw new Failure("network")
      }
    } catch (error) {
      if (a.abort.signal.aborted) throw new Stop()
      if (error instanceof Failure || error instanceof HttpError) throw error
      if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) throw new Timeout()
      throw error
    }
  }

  async function fetchQR(a: Attempt) {
    const body = await request(a, endpoint(API, "/ilink/bot/get_bot_qrcode", { bot_type: "3" }), {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ local_token_list: [] }),
    }, QR_TIMEOUT)
    if (!isRecord(body) || !text(body.qrcode) || !text(body.qrcode_img_content)) throw new Failure("network")
    return { key: text(body.qrcode)!, display: text(body.qrcode_img_content)! }
  }

  async function pair(a: Attempt) {
    let origin = API
    let qr = await fetchQR(a)
    a.qr = qr.display
    publish(a, "qr")
    let code: string | undefined
    let failures = 0

    while (active(a)) {
      if (a.pin !== undefined) {
        code = a.pin
        a.pin = undefined
      }
      let body: Record<string, unknown>
      let state: string
      try {
        const params: Record<string, string> = { qrcode: qr.key }
        if (code) params.verify_code = code
        const raw = await request(a, endpoint(origin, "/ilink/bot/get_qrcode_status", params), { method: "GET", headers: appHeaders() }, QR_POLL_TIMEOUT)
        if (!isRecord(raw) || typeof raw.status !== "string") throw new Failure("network")
        body = raw
        state = raw.status
        failures = 0
      } catch (error) {
        if (error instanceof Stop) throw error
        if (error instanceof Timeout) {
          await wait(a, TICK)
          continue
        }
        failures += 1
        if (failures >= MAX_FAILURES) throw new Failure("network")
        await wait(a, Math.min(TICK * 2 ** (failures - 1), 1_000))
        continue
      }

      if (state.includes("need_verifycode")) {
        code = undefined
        publish(a, "pin")
        if (a.pin === undefined) {
          await new Promise<void>((resolve) => {
            const done = () => {
              a.abort.signal.removeEventListener("abort", done)
              a.wake = undefined
              resolve()
            }
            a.wake = done
            a.abort.signal.addEventListener("abort", done, { once: true })
          })
        }
        continue
      }
      if (state === "wait" || state === "scaned" || state === "scaned_but_redirect") {
        if (state === "scaned") code = undefined
        if (state === "scaned_but_redirect") {
          const redirect = redirectOrigin(body.redirect_host)
          if (!redirect) throw new Failure("network")
          origin = redirect
        }
        publish(a, state === "wait" ? ("id" in status ? status.phase : "qr") : "scanned")
        await wait(a, TICK)
        continue
      }
      if (state === "expired" || state === "verify_code_blocked") {
        code = undefined
        a.refreshes += 1
        if (a.refreshes > MAX_REFRESHES) throw new Failure(state === "expired" ? "expired" : "blocked")
        qr = await fetchQR(a) // refreshed only at the fixed official origin
        origin = API
        a.qr = qr.display
        publish(a, "qr")
        continue
      }
      if (state === "binded_redirect") throw new Failure("already-bound")
      if (state === "confirmed") {
        const credentials = confirmed(a, body, origin)
        a.qr = undefined
        publish(a, "connected")
        await messages(a, credentials)
        return
      }
      await wait(a, TICK)
    }
    throw new Stop()
  }

  async function messages(a: Attempt, c: Credentials) {
    let cursor = ""
    let failures = 0
    let longPoll = LONG_POLL
    const retry = async () => {
      failures += 1
      if (failures >= MAX_FAILURES) throw new Failure("network")
      await wait(a, Math.min(TICK * 2 ** (failures - 1), 1_000))
    }

    while (active(a)) {
      let body: unknown
      try {
        body = await request(a, endpoint(c.origin, "/ilink/bot/getupdates"), {
          method: "POST",
          headers: jsonHeaders(c.token),
          body: JSON.stringify({ get_updates_buf: cursor, base_info: baseInfo() }),
        }, longPoll + 5_000, parseLossless)
      } catch (error) {
        if (error instanceof Stop) throw error
        if (error instanceof Timeout) {
          await wait(a, TICK)
          continue
        }
        if (error instanceof HttpError && (error.status === 401 || error.status === 403)) throw new Failure("auth")
        await retry()
        continue
      }
      if (!isRecord(body)) {
        await retry()
        continue
      }
      const ret = code(body.ret)
      const errcode = code(body.errcode)
      if ((ret !== undefined && ret !== 0) || (errcode !== undefined && errcode !== 0)) {
        if (ret === -14 || errcode === -14) throw new Failure("auth")
        await retry()
        continue
      }
      if (body.msgs !== undefined && !Array.isArray(body.msgs)) {
        await retry()
        continue
      }

      failures = 0
      longPoll = clampLongPoll(body.longpolling_timeout_ms)
      const batch = Array.isArray(body.msgs) ? body.msgs : []
      for (const raw of batch) {
        await handle(a, c, raw)
        if (!active(a)) return
      }
      if (typeof body.get_updates_buf === "string" && body.get_updates_buf) cursor = body.get_updates_buf
      if (batch.length === 0) await wait(a, TICK)
    }
  }

  async function handle(a: Attempt, c: Credentials, raw: unknown) {
    if (!isRecord(raw) || raw.message_type !== 1 || text(raw.group_id)) return
    if (raw.from_user_id !== c.scanner) return
    if (raw.to_user_id != null && raw.to_user_id !== "" && raw.to_user_id !== c.account) return
    if (raw.message_state === 1) return
    const id = inboundID(raw.message_id) ?? inboundID(raw.client_id)
    const context = text(raw.context_token)
    const createdAt = timestamp(raw.create_time_ms)
    const body = inboundText(raw.item_list)
    if (!id || !context || createdAt === undefined || createdAt < c.after || !body) return
    if (Buffer.byteLength(body, "utf8") > MAX_TEXT_BYTES) throw new Failure("reply")

    const key = JSON.stringify([c.binding, id])
    if (!remember(key) || !active(a)) return
    const messageID = stableID(c.binding, id)
    let answer: string | undefined
    try {
      answer = await deps.reply(a.target, messageID, body, a.abort.signal)
    } catch {
      if (!active(a)) return
      throw new Failure("reply")
    }
    if (!active(a)) return
    if (typeof answer !== "string" || !answer.trim()) throw new Failure("reply")
    if (Buffer.byteLength(answer, "utf8") > MAX_TEXT_BYTES) throw new Failure("send")

    let response: unknown
    try {
      response = await request(a, endpoint(c.origin, "/ilink/bot/sendmessage"), {
        method: "POST",
        headers: jsonHeaders(c.token),
        body: JSON.stringify({
          msg: {
            from_user_id: "",
            to_user_id: c.scanner,
            client_id: clientID(c.binding, messageID),
            message_type: 2,
            message_state: 2,
            context_token: context,
            item_list: [{ type: 1, text_item: { text: answer } }],
          },
          base_info: baseInfo(),
        }),
      }, SEND_TIMEOUT)
    } catch (error) {
      if (error instanceof Stop) throw error
      throw new Failure("send")
    }
    if (!isRecord(response)) throw new Failure("send")
    if (response.ret !== undefined && code(response.ret) !== 0) throw new Failure("send")
    if (response.errcode !== undefined && code(response.errcode) !== 0) throw new Failure("send")
  }

  async function run(a: Attempt) {
    try {
      await deps.verify(a.target, a.abort.signal)
    } catch {
      if (active(a)) fail(a, "session")
      return
    }
    if (!active(a)) return
    try {
      await pair(a)
    } catch (error) {
      if (error instanceof Stop || !active(a)) return
      fail(a, error instanceof Failure ? error.reason : "network")
    }
  }

  return {
    async status() {
      return snapshot()
    },
    async start(target) {
      if (disposed) return snapshot()
      if (current && status.phase !== "error") {
        if (sameTarget(current.target, target)) return snapshot()
        throw new Error("Stop the active WeChat binding before starting another")
      }
      current?.abort.abort()
      const a: Attempt = { id: randomUUID(), target: { ...target }, abort: new AbortController(), refreshes: 0 }
      current = a
      publish(a, "starting")
      void run(a)
      return snapshot()
    },
    async pin(id, input) {
      const a = current
      if (!a || a.id !== id || !("id" in status) || status.phase !== "pin") return
      const value = typeof input === "string" ? input.trim() : ""
      if (!/^\d{1,12}$/.test(value)) return
      a.pin = value
      a.wake?.()
    },
    async stop(id) {
      const a = current
      if (!a || a.id !== id) return
      current = undefined
      a.abort.abort()
      a.wake?.()
      status = { phase: "idle" }
    },
    dispose() {
      disposed = true
      const a = current
      current = undefined
      a?.abort.abort()
      a?.wake?.()
      status = { phase: "idle" }
    },
  }
}

async function readCapped(response: Response) {
  if (!response.body) return ""
  const chunks: Uint8Array[] = []
  let total = 0
  for await (const chunk of response.body) {
    total += chunk.byteLength
    if (total > MAX_RESPONSE_BYTES) throw new Failure("network")
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString("utf8")
}

function endpoint(origin: string, path: string, params?: Record<string, string>) {
  const url = new URL(path, `${origin}/`)
  for (const [key, value] of Object.entries(params ?? {})) url.searchParams.set(key, value)
  return url.toString()
}
const appHeaders = () => ({ "iLink-App-Id": APP_ID, "iLink-App-ClientVersion": CLIENT_VERSION })
function jsonHeaders(token?: string) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    AuthorizationType: "ilink_bot_token",
    "X-WECHAT-UIN": randomUin(),
    ...appHeaders(),
  }
  if (token) headers.Authorization = `Bearer ${token}`
  return headers
}
const baseInfo = () => ({ channel_version: VERSION, bot_agent: BOT_AGENT })
const randomUin = () => Buffer.from(String(randomBytes(4).readUInt32BE(0)), "utf8").toString("base64")
const clampLongPoll = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.min(60_000, Math.max(5_000, value)) : LONG_POLL
const sameTarget = (a: WeixinChatTarget, b: WeixinChatTarget) =>
  a.directory === b.directory && a.sessionID === b.sessionID && a.companionID === b.companionID
const text = (value: unknown) => {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const code = (value: unknown) => {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && /^-?\d+$/.test(value)) return Number(value)
  return undefined
}
function parseLossless(raw: string) {
  const reviver = ((key: string, value: unknown, context?: { source?: string }) =>
    key === "message_id" && typeof value === "number" && context?.source ? context.source : value) as (
    key: string,
    value: unknown,
  ) => unknown
  return JSON.parse(raw, reviver)
}
function inboundID(value: unknown) {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value)
  if (typeof value !== "string") return undefined
  const id = value.trim()
  return /^[A-Za-z0-9_.:-]{1,256}$/.test(id) ? id : undefined
}
function timestamp(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && /^\d{1,16}$/.test(value)) return Number(value)
  return undefined
}
function inboundText(items: unknown) {
  if (!Array.isArray(items) || items.length === 0) return undefined
  let body = ""
  for (const item of items) {
    if (!isRecord(item) || item.type !== 1 || item.is_completed === false) return undefined
    const part = item.text_item
    if (!isRecord(part) || typeof part.text !== "string" || part.is_completed === false) return undefined
    body += part.text
  }
  return body.trim() ? body : undefined
}
function confirmed(a: Attempt, body: Record<string, unknown>, origin: string): Credentials {
  const token = text(body.bot_token)
  const scanner = text(body.ilink_user_id)
  const account = text(body.ilink_bot_id)
  if (!token || !scanner || !account) throw new Failure("auth")
  const base = body.baseurl === undefined ? origin : officialOrigin(body.baseurl)
  if (!base) throw new Failure("auth")
  return {
    token,
    scanner,
    account,
    origin: base,
    binding: JSON.stringify([account, scanner, a.target.directory, a.target.companionID, a.target.sessionID]),
    after: Date.now(),
  }
}
function officialOrigin(value: unknown) {
  if (typeof value !== "string" || value.length === 0 || value.length > 2_048) return undefined
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return undefined
  }
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) return undefined
  if (!OFFICIAL_HOST(url.hostname) || url.pathname !== "/" || url.search || url.hash) return undefined
  return url.origin
}
function redirectOrigin(value: unknown) {
  const host = text(value)
  if (!host || !/^[A-Za-z0-9.-]{1,253}$/.test(host)) return undefined
  try {
    const url = new URL(`https://${host}/`)
    return OFFICIAL_HOST(url.hostname) ? url.origin : undefined
  } catch {
    return undefined
  }
}
function stableID(binding: string, inbound: string) {
  const digest = createHash("sha256").update(JSON.stringify([binding, inbound])).digest()
  let tail = ""
  for (let i = 8; i < 22; i++) tail += BASE62[digest[i] % 62]
  return `msg_${digest.subarray(0, 8).toString("hex")}${tail}`
}
const clientID = (binding: string, messageID: string) =>
  `redcode_${createHash("sha256").update(JSON.stringify([binding, messageID])).digest("hex").slice(0, 32)}`
