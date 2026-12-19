import { expect, test } from "bun:test"
import { render } from "solid-js/web"
import { MobileRelay } from "./mobile-relay"

const sessionID = "ses_relay"
const directory = "project"

async function waitFor(check: () => boolean) {
  const end = Date.now() + 4_000
  while (!check() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 10))
  expect(check()).toBe(true)
}

async function withRelay(
  request: (url: URL, options?: RequestInit) => Promise<Response | undefined>,
  run: (relay: {
    host: HTMLElement
    emit: (type: string, properties?: object) => void
    disconnect: () => void
    reconnect: () => Promise<void>
  }) => Promise<void>,
) {
  let events: ReadableStreamDefaultController<Uint8Array> | undefined
  const emit = (type: string, properties: object = {}) => {
    const event = { directory, payload: { type, properties } }
    events!.enqueue(new TextEncoder().encode("data: " + JSON.stringify(event) + "\n\n"))
  }
  const original = globalThis.fetch
  const origin = Object.getOwnPropertyDescriptor(location, "origin")
  Object.defineProperty(location, "origin", { configurable: true, value: "http://localhost" })
  globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), "http://localhost")
    if (url.pathname === "/global/event") {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          events = controller
        },
      })
      return new Response(stream, { headers: { "content-type": "text/event-stream" } })
    }
    const custom = await request(url, init)
    if (custom) return custom
    if (url.pathname === "/session/status") return Response.json({})
    if (url.pathname === "/session/" + sessionID) return Response.json({ title: "Relay" })
    if (url.pathname === "/__mobile/approval") return Response.json({ active: false })
    if (url.pathname.endsWith("/changes")) return Response.json({ latest: 0, cursor: 0, oldest: 0, changes: [] })
    if (url.pathname.endsWith("/message")) return Response.json([])
    throw new Error(url.pathname)
  }, original)
  const host = document.createElement("div")
  document.body.append(host)
  let dispose: (() => void) | undefined
  try {
    dispose = render(() => <MobileRelay directory={directory} sessionID={sessionID} />, host)
    await waitFor(() => !!events)
    await run({
      host,
      emit,
      disconnect() {
        events!.close()
        events = undefined
      },
      async reconnect() {
        await waitFor(() => !!events)
        emit("server.connected")
      },
    })
  } finally {
    dispose?.()
    if (origin) Object.defineProperty(location, "origin", origin)
    else Reflect.deleteProperty(location, "origin")
    globalThis.fetch = original
    host.remove()
  }
}

test("mobile relay keeps streamed status and returns from a capped history window", async () => {
  let version = 0
  let release: (() => void) | undefined
  await withRelay(
    async (url) => {
      if (url.pathname === "/session/status") {
        const type = version === 1 ? "idle" : "busy"
        await new Promise<void>((resolve) => {
          release = resolve
        })
        return Response.json({ [sessionID]: { type } })
      }
      if (url.pathname === "/session/" + sessionID) return Response.json({ title: "Snapshot " + version })
      if (!url.pathname.endsWith("/message")) return
      const end = Number(url.searchParams.get("before")?.slice(4) ?? 440)
      const start = Math.max(0, end - Number(url.searchParams.get("limit")))
      const rows = Array.from({ length: end - start }, (_, i) => {
        const n = start + i
        const id = "msg_" + n
        return {
          info: { id, sessionID, role: "user", time: { created: n } },
          parts: [{ id: "prt_" + n, type: "text", sessionID, messageID: id, text: "Line " + n }],
        }
      })
      return Response.json(rows, { headers: start ? { "x-next-cursor": String(start) } : {} })
    },
    async ({ host, emit }) => {
      const button = (name: string) => host.querySelector<HTMLButtonElement>('[data-action="' + name + '"]')
      const messages = () => [...host.querySelectorAll(".mobile-message p")]
      for (const type of ["busy", "idle"]) {
        version++
        emit("server.connected")
        emit("session.status", { sessionID, status: { type } })
        const action = type === "busy" ? "abort" : "send"
        await waitFor(() => !!release && !!button(action))
        release!()
        release = undefined
        await waitFor(() => host.querySelector("h1")?.textContent === "Snapshot " + version)
        expect(button(action)).not.toBeNull()
      }
      await waitFor(() => messages().at(-1)?.textContent === "Line 439")
      for (const first of [320, 240, 160, 80, 0]) {
        button("older")!.click()
        await waitFor(() => messages()[0]?.textContent === "Line " + first)
      }
      expect(messages().at(-1)?.textContent).toBe("Line 399")
      button("latest")!.click()
      await waitFor(() => messages().at(-1)?.textContent === "Line 439")
    },
  )
})

test("withdrawn approval closes the dialog and offline retry preserves the forget link", async () => {
  const request = {
    id: crypto.randomUUID(),
    sessionID,
    directory,
    path: "source.ts",
    line: 1,
    lines: 10,
    expiresAt: Date.now() + 60_000,
  }
  let available = true
  const decisions: unknown[] = []
  await withRelay(
    async (url, init) => {
      if (url.pathname !== "/__mobile/approval") return
      if (init?.method === "POST") {
        init.signal?.throwIfAborted()
        decisions.push(JSON.parse(String(init.body)))
        return Response.json({ ok: true })
      }
      return Response.json({ active: true, request: available ? request : null })
    },
    async ({ host, emit, disconnect, reconnect }) => {
      const notice = () => host.querySelector<HTMLButtonElement>(".mobile-approval-notice")
      emit("server.connected")
      await waitFor(() => !!notice())
      notice()!.click()
      expect(host.querySelector("dialog")?.textContent).toContain(request.path)
      available = false
      await waitFor(() => !notice())
      expect(host.querySelector("dialog")).toBeNull()
      expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/失效|expired/)
      disconnect()
      await waitFor(() => !!host.querySelector(".mobile-retry"))
      expect(host.querySelector('a[href="/__mobile/forget"]')).not.toBeNull()
      expect(decisions).toEqual([])
      available = true
      request.id = crypto.randomUUID()
      host.querySelector<HTMLButtonElement>(".mobile-retry")!.click()
      await reconnect()
      await waitFor(() => !!notice())
      notice()!.click()
      host.querySelector<HTMLButtonElement>(".mobile-approval-actions button:last-child")!.click()
      await waitFor(() => !notice())
      expect(decisions).toEqual([{ id: request.id, decision: "once" }])
    },
  )
}, 10_000)
