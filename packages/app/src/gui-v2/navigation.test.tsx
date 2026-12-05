import { afterEach, beforeEach, expect, test } from "bun:test"
import { createOpencodeClient } from "@redcode-ai/sdk/v2/client"
import { render } from "solid-js/web"
import { GuiV2Shell } from "./index"

// 导航定向测试；标题回归从本例的 SDK 流送入事件，不替换其他测试共用的 feed 模块。

const serverKey = "nav:test"
const otherServer = "nav:other"
const project = { id: "proj_nav", worktree: "/workspace/nav", name: "Nav project" }
const companion = { id: "comp_nav", name: "Nav companion", soulID: "nav-soul", directory: "/workspace/companion" }
const createdAt = { created: 1700000000000, updated: 1700000000000 }
const sessions = [
  {
    id: "ses_alpha",
    projectID: project.id,
    directory: project.worktree,
    mode: "code",
    title: "Alpha notes",
    time: createdAt,
  },
  {
    id: "ses_beta",
    projectID: project.id,
    directory: project.worktree,
    mode: "code",
    title: "Beta plan",
    time: createdAt,
  },
  {
    id: "ses_gamma",
    projectID: project.id,
    directory: project.worktree,
    mode: "code",
    title: "Gamma log",
    time: createdAt,
  },
]

const cleanups: Array<() => void> = []

function placeKey(server: string) {
  return `RedCode.gui-v2.last-place:${server}`
}

function stored(server: string) {
  const raw = localStorage.getItem(placeKey(server))
  return raw ? JSON.parse(raw) : undefined
}

function resetHash(hash: string) {
  history.replaceState(null, "", hash || location.pathname)
}

function go(hash: string) {
  history.replaceState(null, "", hash)
  window.dispatchEvent(new HashChangeEvent("hashchange"))
}

function clientFor(handle: (url: URL, request: Request) => Response | Promise<Response>) {
  return createOpencodeClient({
    baseUrl: "http://gui-v2-nav.test",
    fetch: Object.assign(
      async (input: RequestInfo | URL) =>
        handle(new URL(input instanceof Request ? input.url : String(input)), new Request(input)),
      { preconnect() {} },
    ),
  })
}

async function waitFor(check: () => boolean) {
  const limit = Date.now() + 2000
  while (!check()) {
    if (Date.now() >= limit) throw Error("Expected UI state did not arrive")
    await Bun.sleep(5)
  }
}

function renderShell(client: ReturnType<typeof clientFor>, key = serverKey) {
  cleanups.push(
    render(() => <GuiV2Shell connect={async () => client} serverKey={key} onReturn={() => {}} />, document.body),
  )
}

function mainMode() {
  return document.querySelector("main")?.getAttribute("data-workspace")
}

function text() {
  return document.body.textContent ?? ""
}

beforeEach(() => {
  localStorage.clear()
  resetHash("#code")
})

afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose()
  document.body.replaceChildren()
  localStorage.clear()
  resetHash("#code")
})

test("an explicit workspace link wins over the last place and becomes the new memory", async () => {
  localStorage.setItem(placeKey(serverKey), JSON.stringify({ mode: "chat", ownerID: "comp_old" }))
  const reads: string[] = []
  const client = clientFor((url) => {
    reads.push(url.pathname)
    if (url.pathname === "/project") return Response.json([project])
    if (url.pathname === "/session") return Response.json([])
    return Response.json([])
  })
  resetHash("#code/proj_nav")
  renderShell(client)
  await waitFor(() => text().includes("Recent sessions"))
  expect(mainMode()).toBe("code")
  expect(document.querySelector('[data-slot="resume"]')).toBeNull()
  expect(reads).not.toContain("/companion")
  expect(stored(serverKey)).toEqual({ mode: "code", ownerID: "proj_nav" })
})

test("a bare launch keeps Code home and offers the last place explicitly", async () => {
  localStorage.setItem(placeKey(serverKey), JSON.stringify({ mode: "chat", ownerID: companion.id }))
  const client = clientFor((url) => {
    if (url.pathname === "/project") return Response.json([project])
    if (url.pathname === "/companion") return Response.json([companion])
    if (url.pathname === "/experimental/session") return Response.json([])
    return Response.json([])
  })
  resetHash("")
  renderShell(client)
  await waitFor(() => !!document.querySelector('[data-action="continue-last"]'))
  expect(mainMode()).toBe("code")
  expect(text()).toContain("Continue last")
  expect(text()).toContain("Chat")

  document.querySelector<HTMLButtonElement>('[data-action="continue-last"]')!.click()
  window.dispatchEvent(new HashChangeEvent("hashchange"))
  await waitFor(() => location.hash === "#chat/comp_nav")
  await waitFor(() => text().includes("Nav companion"))
  expect(mainMode()).toBe("chat")
  expect(document.querySelector('[data-slot="resume"]')).toBeNull()
  expect(stored(serverKey)).toEqual({ mode: "chat", ownerID: companion.id })
})

test("a first bare launch keeps Code default with no resume offer", async () => {
  const client = clientFor((url) => {
    if (url.pathname === "/project") return Response.json([])
    return Response.json([])
  })
  resetHash("")
  renderShell(client)
  await waitFor(() => !!document.querySelector('[data-state="empty"]'))
  expect(mainMode()).toBe("code")
  expect(document.querySelector('[data-action="continue-last"]')).toBeNull()
  expect(localStorage.length).toBe(0)
})

test("a last place from another server is neither read nor overwritten", async () => {
  localStorage.setItem(placeKey(otherServer), JSON.stringify({ mode: "code", ownerID: project.id }))
  const client = clientFor((url) => {
    if (url.pathname === "/project") return Response.json([project])
    return Response.json([])
  })
  resetHash("")
  renderShell(client)
  await waitFor(() => !!document.querySelector(`[data-entry-id="${project.id}"]`))
  expect(document.querySelector('[data-action="continue-last"]')).toBeNull()
  expect(localStorage.getItem(placeKey(otherServer))).toBe(JSON.stringify({ mode: "code", ownerID: project.id }))
  expect(localStorage.getItem(placeKey(serverKey))).toBeNull()
})

test("mode switching keeps each target and the home control clears the current one", async () => {
  const client = clientFor((url) => {
    if (url.pathname === "/project") return Response.json([project])
    if (url.pathname === "/companion") return Response.json([companion])
    if (url.pathname === "/experimental/session") return Response.json([])
    return Response.json([])
  })
  resetHash("#code/proj_nav")
  renderShell(client)
  await waitFor(() => (document.querySelector("main .gui-v2-crumbs")?.textContent ?? "").includes("Nav project"))

  const chat = document.querySelector<HTMLAnchorElement>('nav [data-mode="chat"]')!
  expect(chat.getAttribute("href")).toBe("#chat")
  go("#chat")
  await waitFor(() => mainMode() === "chat" && text().includes("Nav companion"))
  go("#chat/comp_nav")
  await waitFor(() => (document.querySelector("main .gui-v2-crumbs")?.textContent ?? "").includes("Nav companion"))

  const code = document.querySelector<HTMLAnchorElement>('nav [data-mode="code"]')!
  expect(code.getAttribute("href")).toBe("#code/proj_nav")
  go(code.getAttribute("href")!)
  await waitFor(() => location.hash === "#code/proj_nav" && text().includes("Nav project"))

  const home = document.querySelector<HTMLAnchorElement>('[data-nav="home"]')!
  expect(home.getAttribute("href")).toBe("#code")
  go("#code")
  await waitFor(() => mainMode() === "code" && !!document.querySelector('[data-slot="workspace-search"]'))
  expect(document.querySelector(".gui-v2-crumbs")).toBeNull()

  expect(document.querySelector<HTMLAnchorElement>('nav [data-mode="chat"]')!.getAttribute("href")).toBe(
    "#chat/comp_nav",
  )
})

test("the filter covers only loaded sessions, survives the round trip, and restores focus", async () => {
  const client = clientFor((url) => {
    if (url.pathname === "/project") return Response.json([project])
    if (url.pathname === "/session") return Response.json(sessions)
    if (url.pathname === "/session/ses_beta") {
      // 不属于当前项目：视图停在 missing，不挂 reader。
      return Response.json({ ...sessions[1], projectID: "proj_other" })
    }
    return Response.json([])
  })
  resetHash("#code/proj_nav")
  renderShell(client)
  await waitFor(() => !!document.querySelector('[data-slot="session-filter"]'))
  expect(document.querySelectorAll("[data-session-id]").length).toBe(3)

  const input = document.querySelector<HTMLInputElement>('[data-slot="session-filter"]')!
  input.value = "beta"
  input.dispatchEvent(new Event("input", { bubbles: true }))
  await waitFor(() => document.querySelectorAll("[data-session-id]").length === 1)
  expect(document.querySelector('[data-slot="session-filter-count"]')?.textContent).toContain("1 / 3")
  const scope = document.querySelector('[data-slot="session-filter-scope"]')?.textContent ?? ""
  expect(scope).toContain("not the full server history")
  expect(document.querySelector(`[data-session-id="ses_beta"] a`)?.getAttribute("href")).toBe("#code/proj_nav/ses_beta")

  go("#code/proj_nav/ses_beta")
  await waitFor(() => (document.querySelector('[role="alert"]')?.textContent ?? "").includes("not available"))
  const back = document.querySelector<HTMLAnchorElement>('[data-action="back-to-session-list"]')!
  expect(back.getAttribute("href")).toBe("#code/proj_nav")
  expect(document.querySelector('[data-slot="session-filter"]')).toBeNull()
  expect(stored(serverKey)).toEqual({ mode: "code", ownerID: "proj_nav" })

  go("#code/proj_nav")
  await waitFor(() => !!document.querySelector('[data-slot="session-filter"]'))
  const restored = document.querySelector<HTMLInputElement>('[data-slot="session-filter"]')!
  expect(restored.value).toBe("beta")
  expect(document.querySelectorAll("[data-session-id]").length).toBe(1)
  expect(document.activeElement).toBe(restored)

  document.querySelector<HTMLButtonElement>('[data-action="clear-session-filter"]')!.click()
  await waitFor(() => document.querySelectorAll("[data-session-id]").length === 3)
  expect(restored.value).toBe("")
})

test("continuing into a deleted session downgrades the memory to its project", async () => {
  localStorage.setItem(
    placeKey(serverKey),
    JSON.stringify({ mode: "code", ownerID: project.id, sessionID: "ses_gone" }),
  )
  const client = clientFor((url) => {
    if (url.pathname === "/project") return Response.json([project])
    if (url.pathname === "/session/ses_gone") return Response.json({}, { status: 404 })
    return Response.json([])
  })
  resetHash("")
  renderShell(client)
  await waitFor(() => !!document.querySelector('[data-action="continue-last"]'))
  expect(text()).toContain("Nav project")

  document.querySelector<HTMLButtonElement>('[data-action="continue-last"]')!.click()
  window.dispatchEvent(new HashChangeEvent("hashchange"))
  await waitFor(() => location.hash === "#code/proj_nav/ses_gone")
  await waitFor(() => (document.querySelector('[role="alert"]')?.textContent ?? "").includes("not available"))
  await waitFor(() => stored(serverKey)?.sessionID === undefined)
  expect(stored(serverKey)).toEqual({ mode: "code", ownerID: "proj_nav" })
})

test("a generated title updates the h1 and recent row without remounting the reader", async () => {
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined
  let listReads = 0
  const client = clientFor((url) => {
    if (url.pathname === "/global/event") {
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            stream = controller
          },
        }),
        {
          headers: { "Content-Type": "text/event-stream" },
        },
      )
    }
    if (url.pathname === "/project") return Response.json([project])
    if (url.pathname === "/session") {
      listReads++
      return Response.json(sessions)
    }
    if (url.pathname === "/session/ses_alpha") return Response.json(sessions[0])
    return Response.json([])
  })
  resetHash("#code/proj_nav")
  renderShell(client)
  await waitFor(() => !!document.querySelector('[data-slot="session-filter"]'))
  go("#code/proj_nav/ses_alpha")
  await waitFor(() => !!document.querySelector('textarea[data-slot="draft"]'))
  expect(listReads).toBe(1)
  const heading = () => document.querySelector("main h1")?.textContent ?? ""
  expect(heading()).toBe("Alpha notes")
  const editor = document.querySelector('textarea[data-slot="draft"]')

  await waitFor(() => !!stream)
  const event = {
    directory: project.worktree,
    payload: {
      type: "session.updated",
      properties: { info: { id: "ses_alpha", title: "Generated title" } },
    },
  }
  stream!.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`))
  await waitFor(() => heading() === "Generated title")
  // 标题更新不能替换 session 视图的 keyed row，编辑框必须还是同一个节点。
  expect(document.querySelector('textarea[data-slot="draft"]')).toBe(editor)

  go("#code/proj_nav")
  await waitFor(() => !!document.querySelector('[data-session-id="ses_alpha"]'))
  expect(document.querySelector('[data-session-id="ses_alpha"]')?.textContent).toContain("Generated title")
  expect(listReads).toBe(1)
})

test("a saved draft below a project remains reachable outside the recent window", async () => {
  const directory = `${project.worktree}/packages/site`
  const old = { ...sessions[0], id: "ses_saved", directory, time: { created: 1, updated: 1 } }
  const foreign = { ...old, id: "ses_moved", projectID: "another_project" }
  for (const row of [old, foreign]) {
    localStorage.setItem(`RedCode.gui-v2.reader.draft.v1:${JSON.stringify([serverKey, directory, row.id])}`, "unsent")
  }
  const client = clientFor((url) => {
    if (url.pathname === "/project") return Response.json([project])
    if (url.pathname === "/session")
      return Response.json(Array.from({ length: 100 }, (_, i) => ({ ...sessions[0], id: `ses_recent_${i}` })))
    if (url.pathname === `/session/${old.id}`) return Response.json(old)
    if (url.pathname === `/session/${foreign.id}`) return Response.json(foreign)
    return Response.json([])
  })
  resetHash("#code/proj_nav")
  renderShell(client)
  await waitFor(() => !!document.querySelector('[data-draft-session-id="ses_saved"]'))
  expect(document.querySelectorAll("[data-session-id]")).toHaveLength(100)
  expect(document.querySelectorAll("[data-draft-session-id]")).toHaveLength(1)
  expect(document.querySelector('[data-session-id="ses_saved"]')).toBeNull()
})
