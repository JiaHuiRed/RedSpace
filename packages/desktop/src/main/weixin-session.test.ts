import { describe, expect, test } from "bun:test"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createWeixinSession } from "./weixin-session"

const DIRECTORY = join(tmpdir(), "测试", "redspace")
const OTHER_DIRECTORY = join(tmpdir(), "测试", "other")
const SESSION_ID = "ses_abc123"
const OTHER_SESSION_ID = "ses_other456"
const COMPANION_ID = "qiuqiu"
const MESSAGE_ID = "msg_0123456789abcdefghijklmn"
const ANSWER_ID = "msg_fedcba9876543210"
const PASSWORD = "sidecar-secret"
const BASIC = `Basic ${Buffer.from(`redcode:${PASSWORD}`, "utf8").toString("base64")}`

const SESSION_PATH = `/session/${SESSION_ID}`
const MESSAGE_PATH = `${SESSION_PATH}/message/${MESSAGE_ID}`
const MESSAGES_PATH = `${SESSION_PATH}/message`
const PROMPT_PATH = `${SESSION_PATH}/prompt_async`

type Call = {
  url: URL
  method: string
  headers: Headers
  body?: unknown
  redirect?: RequestRedirect
}

type Handler = (call: Call) => Response | Promise<Response>

function transport(handler: Handler) {
  const calls: Call[] = []
  const request = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = new URL(input instanceof Request ? input.url : input.toString())
    const call: Call = {
      url,
      method: init?.method ?? (input instanceof Request ? input.method : "GET"),
      headers: new Headers(input instanceof Request ? input.headers : init?.headers),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      redirect: init?.redirect,
    }
    calls.push(call)
    return handler(call)
  }) as typeof fetch
  return { request, calls }
}

function target() {
  return { directory: DIRECTORY, sessionID: SESSION_ID, companionID: COMPANION_ID }
}

function chatSession(overrides: Record<string, unknown> = {}, sessionID = SESSION_ID) {
  return {
    id: sessionID,
    slug: "qiuqiu-chat",
    projectID: "prj_1",
    directory: DIRECTORY,
    title: "秋秋",
    mode: "chat",
    companionID: COMPANION_ID,
    version: "0.20.13",
    time: { created: 1, updated: 1 },
    ...overrides,
  }
}

function textPart(text: string, extra: Record<string, unknown> = {}) {
  return { id: "prt_text", messageID: MESSAGE_ID, sessionID: SESSION_ID, type: "text", text, ...extra }
}

function userMessage(overrides: Record<string, unknown> = {}, parts = [textPart("你好")], sessionID = SESSION_ID) {
  return {
    info: {
      id: MESSAGE_ID,
      sessionID,
      role: "user",
      time: { created: 1 },
      agent: "chat",
      model: { providerID: "provider", modelID: "model" },
      ...overrides,
    },
    parts,
  }
}

function assistantMessage(overrides: Record<string, unknown> = {}, parts = [textPart("answer")], sessionID = SESSION_ID) {
  return {
    info: {
      id: ANSWER_ID,
      sessionID,
      role: "assistant",
      time: { created: 2, completed: 2 },
      parentID: MESSAGE_ID,
      modelID: "model",
      providerID: "provider",
      mode: "chat",
      agent: "chat",
      path: { cwd: DIRECTORY, root: DIRECTORY },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      finish: "stop",
      ...overrides,
    },
    parts,
  }
}

function missing() {
  return Response.json({ message: "not found" }, { status: 404 })
}

function accepted() {
  return new Response(null, { status: 204 })
}

function expectBoundRequest(call: Call) {
  expect(call.headers.get("authorization")).toBe(BASIC)
  expect(call.redirect).toBe("error")
  expect(call.url.searchParams.get("directory")).toBe(DIRECTORY)
}

function replyTransport(options: {
  text?: string
  session?: (read: number) => Response
  message?: (read: number) => Response
  prompt?: (call: Call) => Response | Promise<Response>
  history?: (call: Call) => Response | Promise<Response>
} = {}) {
  let sessionReads = 0
  let messageReads = 0
  const { request, calls } = transport((call) => {
    if (call.method === "GET" && call.url.pathname === SESSION_PATH) {
      sessionReads += 1
      return options.session?.(sessionReads) ?? Response.json(chatSession())
    }
    if (call.method === "GET" && call.url.pathname === MESSAGE_PATH) {
      messageReads += 1
      return options.message?.(messageReads) ?? (messageReads === 1 ? missing() : Response.json(userMessage({}, [textPart(options.text ?? "你好")])))
    }
    if (call.method === "POST" && call.url.pathname === PROMPT_PATH) {
      return options.prompt?.(call) ?? accepted()
    }
    if (call.method === "GET" && call.url.pathname === MESSAGES_PATH) {
      return options.history?.(call) ?? Response.json([assistantMessage()])
    }
    return Response.json({ message: "unexpected" }, { status: 500 })
  })
  return { request, calls }
}

describe("weixin session", () => {
  test("verify accepts only the exact chat target and sends SDK-style auth plus an encoded directory", async () => {
    const { request, calls } = transport((call) => {
      expect(call.method).toBe("GET")
      expect(call.url.pathname).toBe(SESSION_PATH)
      expect(call.url.search).toContain(encodeURIComponent(DIRECTORY))
      expectBoundRequest(call)
      return Response.json(chatSession())
    })
    const weixin = createWeixinSession({ url: "http://127.0.0.1:4096", username: "redcode", password: PASSWORD }, request)

    await weixin.verify(target(), new AbortController().signal)

    expect(calls).toHaveLength(1)
  })

  for (const [name, value] of [
    ["a different session id", chatSession({ id: "ses_other" })],
    ["a different directory", chatSession({ directory: OTHER_DIRECTORY })],
    ["code mode", chatSession({ mode: "code" })],
    ["another companion", chatSession({ companionID: "someone-else" })],
    ["a child session", chatSession({ parentID: "ses_parent" })],
    ["a session with a pending revert", chatSession({ revert: { messageID: "msg_revert" } })],
    ["an archived session", chatSession({ time: { created: 1, updated: 1, archived: 5 } })],
    ["a session without a timestamp", chatSession({ time: undefined })],
  ] as const) {
    test(`verify rejects ${name}`, async () => {
      const { request } = transport(() => Response.json(value))
      const weixin = createWeixinSession({ url: "http://127.0.0.1:4096", username: "redcode", password: PASSWORD }, request)

      const error = await weixin.verify(target(), new AbortController().signal).catch((caught) => caught)

      expect(error).toBeInstanceOf(Error)
      expect(error.message).toBe("WeChat chat target could not be verified")
      expect(error.message).not.toContain(PASSWORD)
      expect(error.message).not.toContain(BASIC)
    })
  }

  test("verify rejects non-loopback sidecars and invalid targets before making a request", async () => {
    expect(() => createWeixinSession({ url: "http://example.com:4096", username: "redcode", password: PASSWORD })).toThrow("loopback")
    expect(() => createWeixinSession({ url: "https://192.168.1.5:4096", username: "redcode", password: PASSWORD })).toThrow("loopback")

    const { request, calls } = transport(() => {
      throw new Error("no request expected")
    })
    const weixin = createWeixinSession({ url: "http://127.0.0.1:4096", username: "redcode", password: PASSWORD }, request)
    const signal = new AbortController().signal

    await expect(weixin.verify({ ...target(), directory: "relative" }, signal)).rejects.toThrow("absolute")
    await expect(weixin.verify({ ...target(), sessionID: "chat_1" }, signal)).rejects.toThrow("session id")
    await expect(weixin.verify({ ...target(), companionID: "" }, signal)).rejects.toThrow("companion id")

    expect(calls).toHaveLength(0)
  })

  test("reply queues one text part and returns the terminal assistant for the exact local id", async () => {
    const prompts: Call[] = []
    const { request, calls } = replyTransport({
      text: "下雪了",
      prompt: (call) => {
        prompts.push(call)
        return accepted()
      },
      history: () => Response.json([assistantMessage({}, [textPart("answer")])]),
    })
    const weixin = createWeixinSession({ url: "http://127.0.0.1:4096", username: "redcode", password: PASSWORD }, request)

    const answer = await weixin.reply(target(), MESSAGE_ID, "下雪了", new AbortController().signal)

    expect(answer).toBe("answer")
    expect(prompts).toHaveLength(1)
    expect(prompts[0]?.body).toEqual({ messageID: MESSAGE_ID, delivery: "queue", parts: [{ type: "text", text: "下雪了" }] })
    expect(Object.keys(prompts[0]?.body as object).sort()).toEqual(["delivery", "messageID", "parts"])
    expect(prompts[0]?.body).not.toHaveProperty("model")
    expect(prompts[0]?.body).not.toHaveProperty("agent")
    expect(prompts[0]?.body).not.toHaveProperty("tools")
    const history = calls.find((call) => call.method === "GET" && call.url.pathname === MESSAGES_PATH)!
    expect(history.url.searchParams.get("after")).toBe(MESSAGE_ID)
    expect(history.url.searchParams.get("limit")).toBe("100")
    expect(history.url.searchParams.get("view")).toBe("display")
    expect(history.url.searchParams.get("attachments")).toBe("reference")
    expect(calls.filter((call) => call.method === "GET" && call.url.pathname === SESSION_PATH)).toHaveLength(2)
  })

  test("reply ignores a concurrent turn and intermediate text, and recovers the exact terminal answer", async () => {
    const { request, calls } = replyTransport({
      text: "下雪了",
      history: (call) => {
        if (call.url.searchParams.get("after") === MESSAGE_ID)
          return new Response(
            JSON.stringify([
              assistantMessage({ parentID: "msg_someone_else" }, [textPart("别人的回答")]),
              assistantMessage({ finish: "tool-calls" }, [
                { id: "prt_tool", messageID: ANSWER_ID, sessionID: SESSION_ID, type: "tool", callID: "c1", tool: "bash" },
                textPart("忙线中"),
              ]),
            ]),
            { headers: { "content-type": "application/json", "x-next-cursor": "next-page" } },
          )
        return Response.json([
          assistantMessage({}, [textPart("隐藏", { synthetic: true }), textPart("忽略", { ignored: true }), textPart("就是这句")]),
        ])
      },
    })
    const weixin = createWeixinSession({ url: "http://127.0.0.1:4096", username: "redcode", password: PASSWORD }, request)

    const answer = await weixin.reply(target(), MESSAGE_ID, "下雪了", new AbortController().signal)

    expect(answer).toBe("就是这句")
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(1)
  })

  test("reply polls again when the first history read has no reply yet", async () => {
    let historyReads = 0
    const { request } = replyTransport({
      history: () => {
        historyReads += 1
        return historyReads === 1 ? Response.json([]) : Response.json([assistantMessage({}, [textPart("后到的回答")])])
      },
    })
    const weixin = createWeixinSession({ url: "http://127.0.0.1:4096", username: "redcode", password: PASSWORD }, request)

    const answer = await weixin.reply(target(), MESSAGE_ID, "你好", new AbortController().signal)

    expect(answer).toBe("后到的回答")
    expect(historyReads).toBe(2)
  })

  test("reply ignores a compacted summary and returns no text for an errored terminal turn", async () => {
    const { request } = replyTransport({
      history: () =>
        Response.json([
          assistantMessage({ summary: true }, [textPart("压缩摘要")]),
          assistantMessage({ error: { name: "UnknownError" } }, [textPart("错误正文")]),
        ]),
    })
    const weixin = createWeixinSession({ url: "http://127.0.0.1:4096", username: "redcode", password: PASSWORD }, request)

    const answer = await weixin.reply(target(), MESSAGE_ID, "你好", new AbortController().signal)

    expect(answer).toBeUndefined()
  })

  test("reply reuses an existing local user message without posting again", async () => {
    let prompts = 0
    const { request } = replyTransport({
      message: () => Response.json(userMessage()),
      prompt: () => {
        prompts += 1
        return accepted()
      },
      history: () => Response.json([assistantMessage({}, [textPart("重放的回答")])]),
    })
    const weixin = createWeixinSession({ url: "http://127.0.0.1:4096", username: "redcode", password: PASSWORD }, request)

    const answer = await weixin.reply(target(), MESSAGE_ID, "你好", new AbortController().signal)

    expect(answer).toBe("重放的回答")
    expect(prompts).toBe(0)
  })

  test("reply refuses a reused local id with different content", async () => {
    let prompts = 0
    const { request } = replyTransport({
      message: () => Response.json(userMessage({}, [textPart("编辑后的内容")])),
      prompt: () => {
        prompts += 1
        return accepted()
      },
    })
    const weixin = createWeixinSession({ url: "http://127.0.0.1:4096", username: "redcode", password: PASSWORD }, request)

    await expect(weixin.reply(target(), MESSAGE_ID, "原始内容", new AbortController().signal)).rejects.toThrow(
      "different message content",
    )
    expect(prompts).toBe(0)
  })

  test("reply revalidates the target before returning and drops a reply when it was archived", async () => {
    const { request } = replyTransport({
      text: "下雪了",
      session: (read) => Response.json(read === 1 ? chatSession() : chatSession({ time: { created: 1, updated: 1, archived: 9 } })),
    })
    const weixin = createWeixinSession({ url: "http://127.0.0.1:4096", username: "redcode", password: PASSWORD }, request)

    await expect(weixin.reply(target(), MESSAGE_ID, "下雪了", new AbortController().signal)).rejects.toThrow(
      "could not be verified",
    )
  })

  test("reply re-reads the target object before returning if it changed during the turn", async () => {
    const mutable = target()
    const { request, calls } = replyTransport({
      text: "下雪了",
      prompt: () => {
        mutable.directory = OTHER_DIRECTORY
        return accepted()
      },
    })
    const weixin = createWeixinSession({ url: "http://127.0.0.1:4096", username: "redcode", password: PASSWORD }, request)

    await expect(weixin.reply(mutable, MESSAGE_ID, "下雪了", new AbortController().signal)).rejects.toThrow(
      "could not be verified",
    )
    const sessions = calls.filter((call) => call.method === "GET" && call.url.pathname === SESSION_PATH)
    expect(sessions.at(-1)?.url.searchParams.get("directory")).toBe(OTHER_DIRECTORY)
  })

  test("reply stops on abort and never returns a reply completed after stop", async () => {
    const stopped = new AbortController()
    stopped.abort()
    const idle = transport(() => {
      throw new Error("no request expected")
    })
    const idleSession = createWeixinSession({ url: "http://127.0.0.1:4096", username: "redcode", password: PASSWORD }, idle.request)

    await expect(idleSession.reply(target(), MESSAGE_ID, "下雪了", stopped.signal)).rejects.toMatchObject({ name: "AbortError" })
    expect(idle.calls).toHaveLength(0)

    const controller = new AbortController()
    const { request, calls } = replyTransport({
      text: "下雪了",
      history: () => {
        controller.abort()
        return Response.json([assistantMessage({}, [textPart("停止后的回答")])])
      },
    })
    const weixin = createWeixinSession({ url: "http://127.0.0.1:4096", username: "redcode", password: PASSWORD }, request)

    await expect(weixin.reply(target(), MESSAGE_ID, "下雪了", controller.signal)).rejects.toMatchObject({ name: "AbortError" })
    expect(calls.filter((call) => call.method === "GET" && call.url.pathname === SESSION_PATH)).toHaveLength(1)
  })

  test("an ambiguous submit is never reposted and fails cleanly when no local message exists", async () => {
    const realNow = Date.now
    let now = 1_000
    Date.now = () => now
    try {
      let prompts = 0
      const { request } = replyTransport({
        message: (read) => {
          if (read > 1) now = 10_000_000
          return missing()
        },
        prompt: () => {
          prompts += 1
          throw new TypeError("socket closed")
        },
      })
      const weixin = createWeixinSession({ url: "http://127.0.0.1:4096", username: "redcode", password: PASSWORD }, request)

      await expect(weixin.reply(target(), MESSAGE_ID, "下雪了", new AbortController().signal)).rejects.toThrow("could not be submitted")
      expect(prompts).toBe(1)
    } finally {
      Date.now = realNow
    }
  })

  test("an ambiguous submit recovers when the local message was accepted", async () => {
    let prompts = 0
    const { request } = replyTransport({
      text: "下雪了",
      prompt: () => {
        prompts += 1
        throw new TypeError("socket closed")
      },
      history: () => Response.json([assistantMessage({}, [textPart("传输失败后恢复")])]),
    })
    const weixin = createWeixinSession({ url: "http://127.0.0.1:4096", username: "redcode", password: PASSWORD }, request)

    const answer = await weixin.reply(target(), MESSAGE_ID, "下雪了", new AbortController().signal)

    expect(answer).toBe("传输失败后恢复")
    expect(prompts).toBe(1)
  })

  test("a queued message fails cleanly on the bounded deadline", async () => {
    const realNow = Date.now
    let now = 1_000
    Date.now = () => now
    try {
      const { request } = replyTransport({
        text: "下雪了",
        message: (read) => Response.json(userMessage({ delivery: "queued" }, [textPart("下雪了")], SESSION_ID)),
        history: () => {
          now = 10_000_000
          return Response.json([])
        },
      })
      const weixin = createWeixinSession({ url: "http://127.0.0.1:4096", username: "redcode", password: PASSWORD }, request)

      await expect(weixin.reply(target(), MESSAGE_ID, "下雪了", new AbortController().signal)).rejects.toThrow("still queued")
    } finally {
      Date.now = realNow
    }
  })

  test("reply never reads or writes another chat with the same id", async () => {
    const { request, calls } = replyTransport({
      text: "下雪了",
      history: () => Response.json([assistantMessage({}, [textPart("本会话回答")], SESSION_ID)]),
    })
    const weixin = createWeixinSession({ url: "http://127.0.0.1:4096", username: "redcode", password: PASSWORD }, request)

    const answer = await weixin.reply(target(), MESSAGE_ID, "下雪了", new AbortController().signal)

    expect(answer).toBe("本会话回答")
    expect(calls.every((call) => call.url.pathname.startsWith(SESSION_PATH))).toBe(true)
    expect(calls.some((call) => call.url.pathname.includes(OTHER_SESSION_ID))).toBe(false)
  })
})
