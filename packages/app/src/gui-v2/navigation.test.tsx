import { afterEach, beforeEach, expect, test } from "bun:test"
import { createOpencodeClient } from "@redcode-ai/sdk/v2/client"
import { createSignal } from "solid-js"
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

async function waitFor(check: () => boolean, pending?: () => string) {
  const limit = Date.now() + 2000
  while (!check()) {
    if (Date.now() >= limit) throw Error(pending?.() ?? "Expected UI state did not arrive")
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

// 打开事件流但不送任何事件：reader 挂上后保持空闲，测试只关心导航。
function openStream(url: URL) {
  return new Response(
    new ReadableStream<Uint8Array>({
      start() {},
    }),
    { headers: { "Content-Type": "text/event-stream" } },
  )
}

function panelState() {
  return document.querySelector("main .gui-v2-panel")?.getAttribute("data-state")
}

test("desktop recovery replaces the transport without replacing the reader or replaying its draft", async () => {
  const streams: AbortSignal[] = []
  let posts = 0
  const client = clientFor((url, request) => {
    if (request.method === "POST") posts++
    if (url.pathname === "/global/event") {
      streams.push(request.signal)
      return openStream(url)
    }
    if (url.pathname === "/project") return Response.json([project])
    if (url.pathname === "/session/ses_alpha") return Response.json(sessions[0])
    if (url.pathname.endsWith("/changes"))
      return Response.json({ latest: 0, oldest: null, cursor: 0, changes: [], hasMore: false, reset: false })
    return Response.json([])
  })
  const [generation, setGeneration] = createSignal(0)
  const [failed, setFailed] = createSignal(false)
  const restarted = Promise.withResolvers<void>()
  let restarts = 0
  resetHash("#code/proj_nav/ses_alpha")
  cleanups.push(
    render(
      () => (
        <GuiV2Shell
          connect={async () => client}
          serverKey={serverKey}
          onReturn={() => {}}
          networkGeneration={generation()}
          sidecarFailure={
            failed()
              ? {
                  reason: "Recovery attempts exhausted",
                  retry: () => {
                    restarts++
                    return restarted.promise
                  },
                }
              : undefined
          }
        />
      ),
      document.body,
    ),
  )
  const editor = () => document.querySelector<HTMLTextAreaElement>('textarea[data-slot="draft"]')
  const live = () => streams.filter((signal) => !signal.aborted)
  await waitFor(
    () => !!editor() && live().length === 1,
    () => `mount: editor=${!!editor()}, active=${live().length}/${streams.length}`,
  )
  const original = editor()!
  const previous = live()[0]!
  original.value = "keep my unsent draft"
  original.dispatchEvent(new Event("input", { bubbles: true }))
  setFailed(true)
  const retry = document.querySelector<HTMLButtonElement>('[data-slot="sidecar-failed"] button')!
  retry.click()
  retry.click()
  expect(restarts).toBe(1)
  restarted.resolve()
  setFailed(false)
  setGeneration(1)
  await waitFor(() => previous.aborted && live().length === 1)
  expect(live()[0] === previous).toBe(false)
  expect(editor() === original).toBe(true)
  expect(original.value).toBe("keep my unsent draft")
  expect(posts).toBe(0)
})

test("a revisited mode shows its directory from the snapshot and keeps it when the refresh fails", async () => {
  let projectReads = 0
  let fail!: () => void
  let release!: () => void
  const client = clientFor((url) => {
    if (url.pathname === "/project") {
      projectReads++
      if (projectReads === 1) return Response.json([project])
      // 之后每次刷新都挂起，由测试决定失败还是成功。
      return new Promise<Response>((resolve, reject) => {
        fail = () => reject(new TypeError("network down"))
        release = () => resolve(Response.json([project]))
      })
    }
    if (url.pathname === "/companion") return Response.json([companion])
    if (url.pathname === "/experimental/session") return Response.json([])
    return Response.json([])
  })
  resetHash("#code")
  renderShell(client)
  await waitFor(() => !!document.querySelector(`[data-entry-id="${project.id}"]`))
  go("#chat")
  await waitFor(() => !!document.querySelector(`[data-entry-id="${companion.id}"]`))
  expect(projectReads).toBe(1)

  go("#code")
  // 刷新还没回来：旧快照直接接管主体，同步可见，不经过清空的加载态。
  expect(document.querySelector(`[data-entry-id="${project.id}"]`)).not.toBeNull()
  expect(panelState()).toBe("refreshing")
  expect(document.querySelector('main [data-state="loading"]')).toBeNull()
  expect(document.querySelector('main [data-action="retry"]')).toBeNull()
  await waitFor(() => projectReads === 2)

  // 刷新失败：列表还在，失败与重试只出现在它上方。
  fail()
  await waitFor(() => panelState() === "stale")
  expect(document.querySelector(`[data-entry-id="${project.id}"]`)).not.toBeNull()
  expect(document.querySelector('main [data-state="empty"]')).toBeNull()
  document.querySelector<HTMLButtonElement>('main [data-action="retry"]')!.click()
  await waitFor(() => projectReads === 3)
  release()
  await waitFor(() => panelState() === "ready")
  expect(document.querySelector('main [data-action="retry"]')).toBeNull()
})

test("a workspace missing from the snapshot waits for the refresh before it is reported unavailable", async () => {
  let projectReads = 0
  let finish!: () => void
  const client = clientFor((url) => {
    if (url.pathname === "/project") {
      projectReads++
      if (projectReads === 1) return Response.json([project])
      return new Promise<Response>((resolve) => {
        finish = () => resolve(Response.json([project]))
      })
    }
    if (url.pathname === "/companion") return Response.json([companion])
    return Response.json([])
  })
  resetHash("#code")
  renderShell(client)
  await waitFor(() => !!document.querySelector(`[data-entry-id="${project.id}"]`))
  go("#chat")
  await waitFor(() => !!document.querySelector(`[data-entry-id="${companion.id}"]`))

  go("#code/proj_gone/ses_gone")
  // 快照里没有它，但刷新还没确认：不能直接判成已删除。
  await waitFor(() => panelState() === "refreshing" && projectReads === 2)
  expect(document.querySelector('main [role="alert"]')).toBeNull()
  expect(document.querySelector('main [data-action="retry"]')).toBeNull()
  finish()
  await waitFor(() =>
    (document.querySelector('main [role="alert"]')?.textContent ?? "").includes("no longer available"),
  )
})

test("a directory refresh does not remount the session view; only a real identity change does", async () => {
  let projectReads = 0
  let finishRefresh!: (rows: unknown[]) => void
  const client = clientFor((url) => {
    if (url.pathname === "/global/event") return openStream(url)
    if (url.pathname === "/project") {
      projectReads++
      if (projectReads === 1) return Response.json([project])
      return new Promise<Response>((resolve) => {
        finishRefresh = (rows) => resolve(Response.json(rows))
      })
    }
    if (url.pathname === "/companion") return Response.json([companion])
    if (url.pathname === "/session") return Response.json(sessions)
    if (url.pathname === "/session/ses_alpha") return Response.json(sessions[0])
    if (url.pathname === "/session/ses_beta") return Response.json(sessions[1])
    return Response.json([])
  })
  resetHash("#code/proj_nav/ses_alpha")
  renderShell(client)
  await waitFor(() => !!document.querySelector('textarea[data-slot="draft"]'))
  go("#chat/comp_nav")
  await waitFor(() => (document.querySelector("main .gui-v2-crumbs")?.textContent ?? "").includes("Nav companion"))

  // 回到 Code：目录刷新挂起，旧快照让同一个会话立即出现。
  go("#code/proj_nav/ses_alpha")
  await waitFor(() => !!document.querySelector('textarea[data-slot="draft"]') && projectReads === 2)
  const editor = document.querySelector('textarea[data-slot="draft"]')

  // 刷新带回同一工作区的新资料：只更新标题，编辑框还是同一个节点。
  finishRefresh([{ ...project, name: "Renamed project" }])
  await waitFor(() => (document.querySelector("main .gui-v2-crumbs")?.textContent ?? "").includes("Renamed project"))
  expect(document.querySelector('textarea[data-slot="draft"]') === editor).toBe(true)

  // 换到同工作区的另一个会话才是真正的身份切换。
  go("#code/proj_nav/ses_beta")
  await waitFor(() => (document.querySelector("main h1")?.textContent ?? "") === "Beta plan")
  expect(document.querySelector('textarea[data-slot="draft"]') !== editor).toBe(true)
})

test("recent links keep their rows across session switches and a collapsed rail", async () => {
  let holdLists = false
  const pending: Array<() => void> = []
  let railReads = 0
  const client = clientFor((url) => {
    if (url.pathname === "/global/event") return openStream(url)
    if (url.pathname === "/project") return Response.json([project])
    if (url.pathname === "/session" && url.searchParams.get("limit") === "12") {
      railReads++
      if (!holdLists) return Response.json(sessions)
      return new Promise<Response>((resolve) => {
        pending.push(() => resolve(Response.json(sessions)))
      })
    }
    if (url.pathname === "/session") return Response.json(sessions)
    if (url.pathname === "/session/ses_alpha") return Response.json(sessions[0])
    if (url.pathname === "/session/ses_beta") return Response.json(sessions[1])
    return Response.json([])
  })
  resetHash("#code/proj_nav/ses_alpha")
  renderShell(client)
  await waitFor(() => !!document.querySelector('textarea[data-slot="draft"]'))
  const toggle = () => document.querySelector<HTMLButtonElement>('[data-action="toggle-sidebar"]')!
  toggle().click()
  await waitFor(() => !!document.querySelector('[data-rail-session="ses_beta"]'))
  expect(railReads).toBe(1)
  const alpha = document.querySelector('[data-rail-session="ses_alpha"]')
  const box = document.querySelector("[data-slot=rail-recents]")

  // 同一工作区内切会话：近期行不重取也不消失，只更新选中项。
  go("#code/proj_nav/ses_beta")
  await waitFor(() => document.querySelector('[data-rail-session="ses_beta"]')?.getAttribute("aria-current") === "page")
  // DOM 节点只比身份：失败时不要把整个节点打进日志。
  expect(document.querySelector('[data-rail-session="ses_alpha"]') === alpha).toBe(true)
  expect(document.querySelector("[data-slot=rail-recents]") === box).toBe(true)
  expect(railReads).toBe(1)

  // 收起时这一段卸载（不取历史）；再展开先显示记住的行，重取在后台进行。
  holdLists = true
  toggle().click()
  await waitFor(() => document.querySelectorAll("[data-rail-session]").length === 0)
  toggle().click()
  await waitFor(() => railReads === 2)
  const recents = () => document.querySelector("[data-slot=rail-recents]")
  expect(recents()?.getAttribute("aria-busy")).toBe("true")
  expect(recents()?.querySelector('[data-rail-session="ses_alpha"]')?.textContent).toContain("Alpha notes")
  expect(recents()?.querySelector('[data-rail-session="ses_beta"]')?.getAttribute("aria-current")).toBe("page")
  const relinked = recents()?.querySelector('[data-rail-session="ses_alpha"]')
  holdLists = false
  for (const resolve of pending.splice(0)) resolve()
  await waitFor(() => recents()?.getAttribute("aria-busy") === "false")
  // 刷新带回新一批 row 对象：链接按会话 ID 复用，不重建节点。
  expect(recents()?.querySelector('[data-rail-session="ses_alpha"]') === relinked).toBe(true)
})
