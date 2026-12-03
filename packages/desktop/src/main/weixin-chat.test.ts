import { describe, expect, test } from "bun:test"
import type { WeixinChatStatus, WeixinChatTarget } from "@redcode-ai/app/weixin-chat"
import { createWeixinChat, type WeixinChatDeps } from "./weixin-chat"

const target = (suffix = ""): WeixinChatTarget => ({
  directory: `D:/work${suffix}`,
  sessionID: `ses_test${suffix}`,
  companionID: "qiuqiu",
})
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
type Call = { url: URL; init: RequestInit }
function server(handler: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = []
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = { url: new URL(String(input)), init: init ?? {} }
    calls.push(call)
    return handler(call)
  }) as typeof globalThis.fetch
  return { calls, fetch, at: (path: string) => calls.filter((call) => call.url.pathname === path) }
}
async function waitStatus(bridge: ReturnType<typeof createWeixinChat>, match: (status: WeixinChatStatus) => boolean) {
  const end = Date.now() + 3_000
  while (Date.now() < end) {
    const status = await bridge.status()
    if (match(status)) return status
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error("status timeout")
}
async function waitFor(match: () => boolean) {
  const end = Date.now() + 3_000
  while (Date.now() < end) {
    if (match()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error("condition timeout")
}
const header = (call: Call, name: string) => new Headers(call.init.headers).get(name)
const body = (call: Call) => JSON.parse(String(call.init.body))
const confirmedBody = {
  status: "confirmed",
  bot_token: "bot-token",
  ilink_bot_id: "bot-id",
  ilink_user_id: "scanner-id",
  baseurl: "https://ilinkai.weixin.qq.com",
}
function directServer(firstUpdates: () => Response, send: () => Response = () => json({ ret: 0 })) {
  let updates = 0
  return server(({ url }) => {
    if (url.pathname === "/ilink/bot/get_bot_qrcode") return json({ qrcode: "poll-key", qrcode_img_content: "display" })
    if (url.pathname === "/ilink/bot/get_qrcode_status") return json(confirmedBody)
    if (url.pathname === "/ilink/bot/getupdates") return ++updates === 1 ? firstUpdates() : json({ ret: 0, msgs: [], get_updates_buf: "c" })
    if (url.pathname === "/ilink/bot/sendmessage") return send()
    return new Response("", { status: 404 })
  })
}
const inbound = (text: string, extra: Record<string, unknown> = {}) => ({
  message_id: "1001",
  from_user_id: "scanner-id",
  to_user_id: "bot-id",
  client_id: "client-1",
  create_time_ms: Date.now() + 60_000,
  message_type: 1,
  message_state: 2,
  context_token: "context-token",
  item_list: [{ type: 1, is_completed: true, text_item: { text } }],
  ...extra,
})
function updates(msgs: unknown[]) {
  return json({ ret: 0, msgs, get_updates_buf: "cursor-1", longpolling_timeout_ms: 1_000 })
}
function rawMessage(id: string, fields: Record<string, unknown>) {
  return `{"message_id":${id},${Object.entries(fields)
    .filter(([key]) => key !== "message_id")
    .map(([key, value]) => `${JSON.stringify(key)}:${JSON.stringify(value)}`)
    .join(",")}}`
}
function rawUpdates(msgs: string[]) {
  return new Response(
    `{"ret":0,"msgs":[${msgs.join(",")}],"get_updates_buf":"cursor-1","longpolling_timeout_ms":1000}`,
  )
}

describe("weixin chat bridge", () => {
  test("pairs with QR + PIN, binds one private text, and dedupes replay", async () => {
    const replies: Array<{ id: string; text: string }> = []
    let statusStep = 0
    let updateStep = 0
    const srv = server(({ url }) => {
      if (url.pathname === "/ilink/bot/get_bot_qrcode") return json({ qrcode: "poll-key", qrcode_img_content: "display" })
      if (url.pathname === "/ilink/bot/get_qrcode_status") {
        if (url.searchParams.get("verify_code")) return json(confirmedBody)
        return json({ status: ++statusStep === 1 ? "scaned" : "confirmed_but_need_verifycode" })
      }
      if (url.pathname === "/ilink/bot/getupdates") {
        return ++updateStep <= 2 ? updates([inbound("你好")]) : updates([])
      }
      if (url.pathname === "/ilink/bot/sendmessage") return json({ ret: 0 })
      return new Response("", { status: 404 })
    })
    const expected = target()
    const deps: WeixinChatDeps = {
      fetch: srv.fetch,
      verify: async (seen, signal) => {
        expect(seen).toEqual(expected)
        expect(signal.aborted).toBe(false)
      },
      reply: async (_target, id, text) => {
        replies.push({ id, text })
        return "秋秋的答"
      },
    }
    const bridge = createWeixinChat(deps)
    const started = await bridge.start(expected)
    expect(started.phase).toBe("starting")

    const pin = await waitStatus(bridge, (status) => status.phase === "pin")
    expect(JSON.stringify(pin)).toContain("display")
    expect(JSON.stringify(pin)).not.toContain("bot-token")
    await bridge.pin("stale", "999999")
    await bridge.pin(pin.id, "123456")
    const connected = await waitStatus(bridge, (status) => status.phase === "connected")
    expect(JSON.stringify(connected)).not.toContain("bot-token")

    const qrCalls = srv.at("/ilink/bot/get_bot_qrcode").length
    expect((await bridge.start(expected)).phase).toBe("connected")
    expect(srv.at("/ilink/bot/get_bot_qrcode").length).toBe(qrCalls)

    await waitFor(() => replies.length === 1 && srv.at("/ilink/bot/sendmessage").length === 1)
    await waitFor(() => updateStep >= 2)
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(replies).toHaveLength(1)
    expect(replies[0]!.id).toMatch(/^msg_[0-9a-f]{16}[0-9A-Za-z]{14}$/)
    expect(replies[0]!.text).toBe("你好")

    const qr = srv.at("/ilink/bot/get_bot_qrcode")[0]!
    expect(qr.url.searchParams.get("bot_type")).toBe("3")
    expect(header(qr, "iLink-App-Id")).toBe("bot")
    expect(header(qr, "iLink-App-ClientVersion")).toBe("196608")
    expect(header(qr, "AuthorizationType")).toBe("ilink_bot_token")
    expect(header(qr, "Authorization")).toBeNull()
    expect(header(qr, "X-WECHAT-UIN")).toMatch(/^[A-Za-z0-9+/]+=*$/)
    expect(body(qr).local_token_list).toEqual([])

    const poll = srv.at("/ilink/bot/get_qrcode_status")[0]!
    expect(poll.url.searchParams.get("qrcode")).toBe("poll-key")
    expect(poll.url.searchParams.get("qrcode_img_content")).toBeNull()
    expect(srv.at("/ilink/bot/get_qrcode_status").some((call) => call.url.searchParams.get("verify_code") === "123456")).toBe(true)

    const send = srv.at("/ilink/bot/sendmessage")[0]!
    expect(header(send, "Authorization")).toBe("Bearer bot-token")
    expect(body(send).msg).toMatchObject({
      to_user_id: "scanner-id",
      message_type: 2,
      message_state: 2,
      context_token: "context-token",
      item_list: [{ type: 1, text_item: { text: "秋秋的答" } }],
    })
    expect(body(send).base_info).toEqual({ channel_version: "3.0.0-beta-1", bot_agent: "RedSpace" })

    await bridge.stop(pin.id)
    expect(await bridge.status()).toEqual({ phase: "idle" })
  })

  test("keeps uint64 IDs, ignores group/bot/other/partial/old messages", async () => {
    const replies: string[] = []
    const fresh = Date.now() + 60_000
    const old = Date.now() - 60_000
    const valid = (text: string, extra: Record<string, unknown> = {}) => inbound(text, { create_time_ms: fresh, ...extra })
    const srv = directServer(() =>
      rawUpdates([
        rawMessage("9007199254740993", valid("first")),
        rawMessage("9007199254740992", valid("second")),
        rawMessage("2003", valid("group", { group_id: "group-1" })),
        rawMessage("2004", valid("bot", { message_type: 2 })),
        rawMessage("2005", valid("other", { from_user_id: "someone-else" })),
        rawMessage("2006", valid("partial", { message_state: 1 })),
        rawMessage("2007", valid("old", { create_time_ms: old })),
        rawMessage("2008", valid("other-bot", { to_user_id: "another-bot" })),
      ]),
    )
    const bridge = createWeixinChat({
      fetch: srv.fetch,
      verify: async () => {},
      reply: async (_target, id, text) => {
        expect(id).toMatch(/^msg_[0-9a-f]{16}[0-9A-Za-z]{14}$/)
        replies.push(text)
        return `answer:${text}`
      },
    })
    const started = await bridge.start(target())
    if (!("id" in started)) throw new Error("missing id")
    await waitFor(() => replies.length === 2)
    expect(replies).toEqual(["first", "second"])
    const ids = srv.at("/ilink/bot/sendmessage").map((call) => body(call).msg.client_id)
    expect(new Set(ids).size).toBe(2)
    await bridge.stop(started.id)
  })

  test("namespaces message IDs and drops pre-pair replay across bindings", async () => {
    const replies = new Map<string, string[]>()
    async function run(label: string, text: string) {
      const fresh = Date.now() + 60_000
      const srv = directServer(() =>
        rawUpdates([
          rawMessage("777", inbound("old", { create_time_ms: Date.now() - 60_000 })),
          rawMessage("777", inbound(text, { create_time_ms: fresh })),
        ]),
      )
      const bridge = createWeixinChat({
        fetch: srv.fetch,
        verify: async () => {},
        reply: async (_target, id, value) => {
          replies.set(label, [...(replies.get(label) ?? []), id])
          return `answer:${value}`
        },
      })
      const started = await bridge.start(target(label))
      if (!("id" in started)) throw new Error("missing id")
      await waitFor(() => (replies.get(label)?.length ?? 0) === 1)
      expect(srv.calls.every((call) => call.url.hostname.endsWith("weixin.qq.com"))).toBe(true)
      await bridge.stop(started.id)
    }
    await run("a", "from-a")
    await run("b", "from-b")
    expect(replies.get("a")![0]).not.toBe(replies.get("b")![0])
  })

  test("does not replace or abort an active binding", async () => {
    const signals = new Map<string, AbortSignal>()
    const releases = new Map<string, () => void>()
    const srv = directServer(() => updates([]))
    const bridge = createWeixinChat({
      fetch: srv.fetch,
      verify: async (value, signal) => {
        signals.set(value.sessionID, signal)
        if (value.directory.endsWith("a")) await new Promise<void>((resolve) => releases.set(value.sessionID, resolve))
      },
      reply: async () => undefined,
    })
    const first = await bridge.start(target("a"))
    if (!("id" in first)) throw new Error("missing id")
    const again = await bridge.start(target("a"))
    expect(again).toMatchObject({ id: first.id, phase: "starting" })
    expect(signals.size).toBe(1)
    await expect(bridge.start(target("b"))).rejects.toThrow("Stop the active WeChat binding")
    expect(signals.get("ses_testa")!.aborted).toBe(false)
    await bridge.stop(first.id)
    expect(await bridge.status()).toEqual({ phase: "idle" })
    const second = await bridge.start(target("b"))
    if (!("id" in second)) throw new Error("missing id")
    await waitStatus(bridge, (status) => status.phase === "connected")
    await bridge.stop(second.id)
    expect(signals.get("ses_testa")!.aborted).toBe(true)
    expect(releases.size).toBe(1)
  })

  test("sends nothing after stop while a reply is pending", async () => {
    let release!: (answer: string) => void
    let called = false
    const srv = directServer(() => updates([inbound("please")]))
    const bridge = createWeixinChat({
      fetch: srv.fetch,
      verify: async () => {},
      reply: async () => {
        called = true
        return new Promise<string>((resolve) => (release = resolve))
      },
    })
    const started = await bridge.start(target())
    if (!("id" in started)) throw new Error("missing id")
    await waitFor(() => called)
    await bridge.stop(started.id)
    release("late answer")
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(srv.at("/ilink/bot/sendmessage")).toHaveLength(0)
    expect(await bridge.status()).toEqual({ phase: "idle" })
  })

  test("resets polling to the fixed official origin after a QR refresh", async () => {
    let qrPosts = 0
    const srv = server(({ url }) => {
      if (url.pathname === "/ilink/bot/get_bot_qrcode") {
        const value = `poll-${++qrPosts}`
        return json({ qrcode: value, qrcode_img_content: `display-${value}` })
      }
      if (url.pathname === "/ilink/bot/get_qrcode_status") {
        if (url.hostname === "ilinkai2.weixin.qq.com") return json({ status: "expired" })
        if (url.searchParams.get("qrcode") === "poll-1")
          return json({ status: "scaned_but_redirect", redirect_host: "ilinkai2.weixin.qq.com" })
        return json(confirmedBody)
      }
      if (url.pathname === "/ilink/bot/getupdates") return json({ ret: 0, msgs: [], get_updates_buf: "c" })
      return json({ ret: 0 })
    })
    const bridge = createWeixinChat({ fetch: srv.fetch, verify: async () => {}, reply: async () => undefined })
    const started = await bridge.start(target())
    if (!("id" in started)) throw new Error("missing id")
    await waitStatus(bridge, (status) => status.phase === "connected")
    const polls = srv.at("/ilink/bot/get_qrcode_status")
    expect(polls[0]!.url.hostname).toBe("ilinkai.weixin.qq.com")
    expect(polls[1]!.url.hostname).toBe("ilinkai2.weixin.qq.com")
    expect(polls[2]!.url.hostname).toBe("ilinkai.weixin.qq.com")
    expect(polls[2]!.url.searchParams.get("qrcode")).toBe("poll-2")
    expect(srv.at("/ilink/bot/get_bot_qrcode").every((call) => call.url.hostname === "ilinkai.weixin.qq.com")).toBe(true)
    await bridge.stop(started.id)
  })

  test("rejects unusable QR, missing bot ID, hostile redirects, and expired codes", async () => {
    async function failure(handler: (call: Call) => Response | Promise<Response>, reason: string) {
      const srv = server(handler)
      const bridge = createWeixinChat({ fetch: srv.fetch, verify: async () => {}, reply: async () => undefined })
      const started = await bridge.start(target())
      if (!("id" in started)) throw new Error("missing id")
      const status = await waitStatus(bridge, (value) => value.phase === "error")
      expect(status).toMatchObject({ phase: "error", reason })
      bridge.dispose()
      return srv
    }
    const missingImage = await failure(
      ({ url }) =>
        url.pathname === "/ilink/bot/get_bot_qrcode"
          ? json({ qrcode: "poll-key" })
          : new Response("", { status: 404 }),
      "network",
    )
    expect(missingImage.at("/ilink/bot/get_qrcode_status")).toHaveLength(0)

    let qr = 0
    const expired = await failure(
      ({ url }) => {
        if (url.pathname === "/ilink/bot/get_bot_qrcode") {
          const value = `qr-${++qr}`
          return json({ qrcode: value, qrcode_img_content: value })
        }
        if (url.pathname === "/ilink/bot/get_qrcode_status") return json({ status: "expired" })
        return new Response("", { status: 404 })
      },
      "expired",
    )
    expect(expired.at("/ilink/bot/get_bot_qrcode")).toHaveLength(4)

    await failure(
      ({ url }) =>
        url.pathname === "/ilink/bot/get_bot_qrcode"
          ? json({ qrcode: "poll-key", qrcode_img_content: "display" })
          : json({ status: "verify_code_blocked" }),
      "blocked",
    )
    await failure(
      ({ url }) =>
        url.pathname === "/ilink/bot/get_bot_qrcode"
          ? json({ qrcode: "poll-key", qrcode_img_content: "display" })
          : json({ status: "binded_redirect" }),
      "already-bound",
    )

    const redirect = await failure(
      ({ url }) =>
        url.pathname === "/ilink/bot/get_bot_qrcode"
          ? json({ qrcode: "poll-key", qrcode_img_content: "display" })
          : json({ status: "scaned_but_redirect", redirect_host: "https://evil.example" }),
      "network",
    )
    expect(redirect.calls.every((call) => call.url.hostname.endsWith("weixin.qq.com"))).toBe(true)

    let confirmed = 0
    const badConfirm = await failure(
      ({ url }) => {
        if (url.pathname === "/ilink/bot/get_bot_qrcode")
          return json({ qrcode: "poll-key", qrcode_img_content: "display" })
        if (url.pathname === "/ilink/bot/get_qrcode_status")
          return json(confirmed++ === 0 ? { ...confirmedBody, ilink_bot_id: undefined } : { ...confirmedBody, baseurl: "https://evil.example" })
        return new Response("", { status: 404 })
      },
      "auth",
    )
    expect(badConfirm.calls.every((call) => call.url.hostname.endsWith("weixin.qq.com"))).toBe(true)
  })

  test("reports reply, send, auth, and size failures without raw upstream text", async () => {
    async function failure(
      serverFactory: () => ReturnType<typeof server>,
      deps: Partial<WeixinChatDeps>,
      reason: string,
    ) {
      const srv = serverFactory()
      const bridge = createWeixinChat({ fetch: srv.fetch, verify: async () => {}, reply: async () => "answer", ...deps })
      const started = await bridge.start(target())
      if (!("id" in started)) throw new Error("missing id")
      const status = await waitStatus(bridge, (value) => value.phase === "error")
      expect(status).toMatchObject({ phase: "error", reason })
      expect(JSON.stringify(status)).not.toContain("bot-token")
      bridge.dispose()
      return srv
    }

    const noReply = await failure(
      () => directServer(() => updates([inbound("hi")])),
      { reply: async () => undefined },
      "reply",
    )
    expect(noReply.at("/ilink/bot/sendmessage")).toHaveLength(0)

    await failure(
      () => directServer(() => updates([inbound("hi")]), () => json({ ret: 1 })),
      {},
      "send",
    )
    await failure(
      () => directServer(() => updates([inbound("hi")]), () => json({ ret: 0, errcode: 1 })),
      {},
      "send",
    )
    await failure(
      () => directServer(() => json({ ret: -14 }), () => json({ ret: 0 })),
      {},
      "auth",
    )
    await failure(
      () => directServer(() => new Response("", { status: 401 }), () => json({ ret: 0 })),
      {},
      "auth",
    )
    const tooLong = "x".repeat(16 * 1024 + 1)
    const oversized = await failure(
      () => directServer(() => updates([inbound(tooLong)])),
      {},
      "reply",
    )
    expect(oversized.at("/ilink/bot/sendmessage")).toHaveLength(0)
    await failure(
      () => directServer(() => updates([inbound("hi")])),
      { reply: async () => tooLong },
      "send",
    )

    const huge = await failure(
      () =>
        server(({ url }) =>
          url.pathname === "/ilink/bot/get_bot_qrcode"
            ? json({ qrcode: "poll-key", qrcode_img_content: "x".repeat(2 * 1024 * 1024 + 1) })
            : new Response("", { status: 404 }),
        ),
      {},
      "network",
    )
    expect(huge.at("/ilink/bot/get_qrcode_status")).toHaveLength(0)
  })
})
