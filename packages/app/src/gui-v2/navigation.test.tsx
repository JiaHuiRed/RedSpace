import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { createOpencodeClient } from "@redcode-ai/sdk/v2/client"
import type { DesktopPetBridge, DesktopPetSnapshot } from "@redcode-ai/ui/desktop-pet"
import { teachBaby, type Baby } from "@redcode-ai/ui/token-baby"
import { createSignal } from "solid-js"
import { render } from "solid-js/web"
import { removePersisted } from "@/utils/persist"
import { GuiV2Shell } from "./index"
import { workspaceAppearance, workspaceSettingsActions } from "./workspace-settings-state"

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

// 已挂载的 reader / 首页区域都会顺带取数据。空数组在 goal 或 usage 上不是合法契约，
// 会让对应面板落成 role=alert，和真正的工作区缺失混在一起；这里统一回合法空值。
const clearedGoal = { status: "cleared", text: "", tokens_used: 0, turn_count: 0 }
const emptyUsage = {
  range: "all",
  sessions: 0,
  messages: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
  cost: 0,
  activeDays: 0,
  currentStreak: 0,
  longestStreak: 0,
  daily: [],
  models: [],
  dailyByModel: [],
}

function emptyFallback(url: URL) {
  if (/^\/session\/[^/]+\/goal$/.test(url.pathname)) return Response.json(clearedGoal)
  if (url.pathname === "/session/usage") return Response.json(emptyUsage)
  if (url.pathname === "/provider") return Response.json({ all: [] })
  return Response.json([])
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
    render(() => <GuiV2Shell connect={async () => client} serverKey={key} />, document.body),
  )
}

function mainMode() {
  return document.querySelector("main")?.getAttribute("data-workspace")
}

function text() {
  return document.body.textContent ?? ""
}

function homeProject() {
  return document.querySelector<HTMLButtonElement>("[data-home-project]")
}

function openHomeProjects() {
  homeProject()!.click()
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  resetHash("#code")
})

afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose()
  document.body.replaceChildren()
  localStorage.clear()
  sessionStorage.clear()
  resetHash("#code")
})

test("both home targets use the same wallpaper and sessions keep their own large uploads", async () => {
  using createURL = spyOn(URL, "createObjectURL")
  using revokeURL = spyOn(URL, "revokeObjectURL")
  resetHash("#code/proj_nav/ses_alpha")
  // Persisted settings can hydrate after the shell mounts. Wait for this shell's write handler.
  const beforeMount = workspaceSettingsActions.setChatBackground
  renderShell(clientFor(emptyFallback))
  await waitFor(() => workspaceSettingsActions.setChatBackground !== beforeMount)
  const previous = workspaceAppearance()
  workspaceSettingsActions.setChatBackground(`data:image/png;base64,${"AQID".repeat(750_000)}`)
  workspaceSettingsActions.setHomeBackground("data:image/webp;base64,ZGV2")
  const shownURL = () => {
    const root = document.querySelector<HTMLElement>('[data-component="gui-v2"]')!
    return root.style.getPropertyValue("--workbench-wallpaper").match(/^url\("(blob:[^"]+)"\)$/)?.[1]
  }
  try {
    await waitFor(() => !!shownURL(), () => "Initial session wallpaper was not applied")
    const chat = shownURL()!
    expect(chat).toStartWith("blob:")
    const image = createURL.mock.calls.at(-1)![0] as Blob
    expect(image.type).toBe("image/png")
    expect(image.size).toBe(2_250_000)

    go("#code")
    await waitFor(() => !!shownURL() && shownURL() !== chat, () => "Code home wallpaper was not applied")
    expect(await (createURL.mock.calls.at(-1)![0] as Blob).text()).toBe("dev")
    expect(revokeURL).toHaveBeenCalledWith(chat)

    const home = shownURL()
    go("#home")
    await waitFor(() => mainMode() === "chat")
    expect(shownURL()).toBe(home)
    workspaceSettingsActions.setHomeBackground("")
    await waitFor(() => !!shownURL() && shownURL() !== home)
    expect((createURL.mock.calls.at(-1)![0] as Blob).size).toBe(image.size)
  } finally {
    workspaceSettingsActions.setChatBackground(previous.chatBackground)
    workspaceSettingsActions.setHomeBackground(previous.homeBackground)
  }
})

test("opening an archived Code conversation reads its history and restores it only on request", async () => {
  let archived = true
  let restores = 0
  const client = clientFor(async (url, req) => {
    if (url.pathname === "/project") return Response.json([project])
    if (url.pathname === "/global/event") return openStream(url)
    if (url.pathname === "/session/ses_alpha") {
      if (req.method === "PATCH") {
        expect(await req.json()).toMatchObject({ unarchive: true })
        restores++
        archived = false
      }
      return Response.json({ ...sessions[0], time: { ...createdAt, archived: archived ? 123 : undefined } })
    }
    if (url.pathname === "/session/ses_alpha/message") return Response.json([])
    return emptyFallback(url)
  })
  resetHash("#code/proj_nav/ses_alpha")
  renderShell(client)
  await waitFor(() => !!document.querySelector("[data-slot=archived-session]"))
  expect(document.querySelector("[data-slot=draft]")).toBeNull()
  expect(restores).toBe(0)
  document.querySelector<HTMLButtonElement>("[data-slot=archived-session] button")!.click()
  await waitFor(() => !!document.querySelector("[data-slot=draft]"))
  expect(restores).toBe(1)
  expect(location.hash).toBe("#code/proj_nav/ses_alpha")
})

test("an explicit workspace link wins over the last place and becomes the new memory", async () => {
  localStorage.setItem(placeKey(serverKey), JSON.stringify({ mode: "chat", ownerID: "comp_old" }))
  const reads: string[] = []
  const client = clientFor((url) => {
    reads.push(url.pathname)
    if (url.pathname === "/project") return Response.json([project])
    if (url.pathname === "/session") return emptyFallback(url)
    return emptyFallback(url)
  })
  resetHash("#code/proj_nav")
  renderShell(client)
  await waitFor(() => (homeProject()?.textContent ?? "").includes("Nav project"))
  expect(mainMode()).toBe("code")
  expect(document.querySelector('[data-slot="resume"]') === null).toBe(true)
  // 工作台的新会话 composer 会读取伙伴列表；这里要保证的是没有去恢复记忆里的旧伙伴。
  expect(reads.some((path) => path.includes("comp_old"))).toBe(false)
  expect(stored(serverKey)).toEqual({ mode: "code", ownerID: "proj_nav" })
})

test("home and the workspace dock continue the same companion, with separate project drafts", async () => {
  const today = { id: "ses_today", mode: "chat", companionID: companion.id, directory: companion.directory,
    title: "Today", time: { created: Date.now(), updated: Date.now() } }
  const older = { ...today, id: "ses_yesterday", time: createdAt }
  const client = clientFor((url) => {
    if (url.pathname === "/project") return Response.json([project])
    if (url.pathname === "/companion") return Response.json([companion])
    if (url.pathname === "/experimental/session") return Response.json([today, older])
    if (url.pathname === "/session/ses_today") return Response.json(today)
    if (url.pathname === "/session/ses_yesterday/message") return Response.json([
      { info: { role: "user", time: createdAt }, parts: [{ type: "text", text: "Yesterday's lantern" }] },
      { info: { role: "user", time: createdAt, id: "msg_voice" }, parts: [{
        type: "file", sessionID: older.id, messageID: "msg_voice", id: "prt_voice", metadata: { voice: "previous" },
        mime: "audio/wav", filename: "voice.wav", url: "data:audio/wav;base64,UklGRg==",
      }] },
    ])
    return emptyFallback(url)
  })
  resetHash("#home")
  cleanups.push(render(() => (
    <GuiV2Shell connect={async () => client} serverKey={serverKey} computerUse={{
      subscribe: () => () => {},
      command: async () => { throw Error("No window selected") },
    }} />
  ), document.body))
  await waitFor(() => !!document.querySelector(".daily-history button"))
  expect(location.hash).toBe(`#home/${companion.id}/ses_today`)
  expect(mainMode()).toBe("chat")
  document.querySelector<HTMLButtonElement>(".daily-history button")!.click()
  await waitFor(() => text().includes("Yesterday's lantern"))
  expect(document.querySelector('.daily-history [data-action="voice-play"]')).not.toBeNull()
  go("#code/proj_nav")
  await waitFor(() => !!document.querySelector('[data-action="daily-toggle"]'))
  document.querySelector<HTMLButtonElement>('[data-action="daily-toggle"]')!.click()
  await waitFor(() => !!document.querySelector("#daily-dock .daily-history button"))
  expect(location.hash).toBe("#code/proj_nav")
  await waitFor(() => document.querySelectorAll('textarea[data-slot="draft"]').length === 2)
})

test("a first launch without a companion offers the cottage and workspaces", async () => {
  resetHash("")
  renderShell(clientFor(emptyFallback))
  await waitFor(() => !!homeProject() && mainMode() === "chat")
  expect(document.querySelector(".gui-v2-companion-home")).toBeNull()
  document.querySelector<HTMLButtonElement>('[data-action="choose-companion"]')!.click()
  await waitFor(() => !!document.querySelector("dialog[open] [data-slot=companion-vacancy]"))
  expect(document.querySelector('[data-action="continue-last"]')).toBeNull()
})

test("a last place from another server is neither read nor overwritten", async () => {
  localStorage.setItem(placeKey(otherServer), JSON.stringify({ mode: "code", ownerID: project.id }))
  const client = clientFor((url) => {
    if (url.pathname === "/project") return Response.json([project])
    return emptyFallback(url)
  })
  resetHash("#code")
  renderShell(client)
  await waitFor(() => (homeProject()?.textContent ?? "").includes("Nav project"))
  expect(homeProject() !== null).toBe(true)
  expect(document.querySelector('[data-action="continue-last"]') === null).toBe(true)
  expect(localStorage.getItem(placeKey(otherServer))).toBe(JSON.stringify({ mode: "code", ownerID: project.id }))
  expect(localStorage.getItem(placeKey(serverKey))).toBeNull()
})

test("the home picker, rail and cottage share one workspace and keep separate drafts", async () => {
  const other = { ...companion, id: "other", name: "Other", directory: "/workspace/other" }
  const first = { ...companion, name: "秋秋" }
  const client = clientFor((url) => {
    if (url.pathname === "/project") return Response.json([project])
    if (url.pathname === "/companion") return Response.json([first, other])
    return emptyFallback(url)
  })
  resetHash("#home")
  renderShell(client)
  const editor = () => document.querySelector<HTMLTextAreaElement>('textarea[data-slot="draft"]')
  const click = (selector: string) => document.querySelector<HTMLButtonElement>(selector)!.click()
  const fill = (draft: string) => {
    editor()!.value = draft
    editor()!.dispatchEvent(new InputEvent("input", { bubbles: true }))
  }
  await waitFor(() => editor()?.placeholder.includes("秋秋") === true)
  const home = document.querySelector(".workbench-home")
  expect(document.querySelector('nav [data-mode]')).toBeNull()
  fill("daily draft")
  openHomeProjects()
  await waitFor(() => !!document.querySelector("[data-home-project-id]"))
  expect(location.hash).toBe("#home")
  click("[data-home-project-id]")
  await waitFor(() => !!document.querySelector("[data-home-tree]") && editor()?.value === "")
  expect(document.querySelector(".workbench-home") === home).toBe(true)
  expect(document.querySelectorAll("textarea[data-slot=draft]")).toHaveLength(1)
  fill("project draft")
  click('[data-action="rail-manage-companions"]')
  await waitFor(() => !!document.querySelector("dialog[open] .gui-v2-companion-room"))
  expect(document.querySelector(`[data-entry-id="${companion.id}"] a`)?.getAttribute("href")).toBe("#chat/comp_nav")
  click('[data-action="companion-home-close"]')
  expect(location.hash).toBe("#code/proj_nav")
  expect(editor()?.value).toBe("project draft")
  click('[data-action="choose-companion"]')
  await waitFor(() => editor()?.value === "daily draft")
  click('[data-action="choose-companion"]')
  click('[data-home-companion-id="other"]')
  await waitFor(() => editor()?.placeholder.includes("Other") === true)
  expect(editor()?.value).toBe("")
  go("#code/proj_nav")
  await waitFor(() => editor()?.value === "project draft")
  go("#home")
  await waitFor(() => editor()?.placeholder.includes("Other") === true)
  go("#home/comp_nav")
  await waitFor(() => editor()?.value === "daily draft")
  expect(document.querySelector(".workbench-home") === home).toBe(true)
})

test("the filter covers only loaded sessions, survives the round trip, and restores focus", async () => {
  const chatSessions = [
    { id: "ses_chat_a", companionID: companion.id, directory: companion.directory, mode: "chat", title: "Chat alpha", time: createdAt },
    { id: "ses_chat_b", companionID: companion.id, directory: companion.directory, mode: "chat", title: "Chat beta", time: createdAt },
    { id: "ses_chat_c", companionID: companion.id, directory: companion.directory, mode: "chat", title: "Chat gamma", time: createdAt },
  ]
  const client = clientFor((url) => {
    if (url.pathname === "/project") return Response.json([project])
    if (url.pathname === "/companion") return Response.json([companion])
    if (url.pathname === "/experimental/session") return Response.json(chatSessions)
    // 单条读取时不再属于当前伙伴：视图停在 missing，不挂 reader。
    if (url.pathname === "/session/ses_chat_b") return Response.json({ ...chatSessions[1], companionID: "comp_other" })
    return emptyFallback(url)
  })
  resetHash("#chat/comp_nav")
  renderShell(client)
  await waitFor(() => !!document.querySelector('[data-slot="session-filter"]'))
  expect(document.querySelectorAll("[data-session-id]").length).toBe(3)

  const input = document.querySelector<HTMLInputElement>('[data-slot="session-filter"]')!
  input.value = "beta"
  input.dispatchEvent(new Event("input", { bubbles: true }))
  await waitFor(() => document.querySelectorAll("[data-session-id]").length === 1)
  expect(document.querySelector('[data-slot="session-filter-count"]')?.textContent).toContain("1 / 3")
  const scope = document.querySelector('[data-slot="session-filter-scope"]')?.textContent ?? ""
  expect(scope).toContain("Filters sessions already shown here")
  expect(document.querySelector(`[data-session-id="ses_chat_b"] a`)?.getAttribute("href")).toBe(
    "#chat/comp_nav/ses_chat_b",
  )

  go("#chat/comp_nav/ses_chat_b")
  await waitFor(() => (document.querySelector('[role="alert"]')?.textContent ?? "").includes("not available"))
  const back = document.querySelector<HTMLAnchorElement>('[data-action="back-to-session-list"]')!
  expect(back.getAttribute("href")).toBe("#chat/comp_nav")
  expect(document.querySelector('[data-slot="session-filter"]') === null).toBe(true)
  expect(stored(serverKey)).toEqual({ mode: "chat", ownerID: "comp_nav" })

  go("#chat/comp_nav")
  await waitFor(() => !!document.querySelector('[data-slot="session-filter"]'))
  const restored = document.querySelector<HTMLInputElement>('[data-slot="session-filter"]')!
  expect(restored.value).toBe("beta")
  expect(document.querySelectorAll("[data-session-id]").length).toBe(1)
  expect(document.activeElement === restored).toBe(true)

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
    return emptyFallback(url)
  })
  resetHash("#code")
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

test("a generated title updates the h1 and the island history row without remounting the reader", async () => {
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined
  // 服务端在 session.updated 之后，列表与单条读取都会返回新标题。
  const rows = sessions.map((row) => ({ ...row }))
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
    if (url.pathname === "/session") return Response.json(rows)
    if (url.pathname === "/session/ses_alpha") return Response.json(rows[0])
    return emptyFallback(url)
  })
  resetHash("#code/proj_nav/ses_alpha")
  renderShell(client)
  await waitFor(() => !!document.querySelector('textarea[data-slot="draft"]'), () => "reader draft did not mount")
  const heading = () => document.querySelector("main h1")?.textContent ?? ""
  expect(heading()).toBe("Alpha notes")
  const editor = document.querySelector('textarea[data-slot="draft"]')

  await waitFor(() => !!stream, () => "event stream did not open")
  const updated = { ...rows[0], title: "Generated title" }
  rows[0] = updated
  const event = {
    directory: project.worktree,
    payload: {
      type: "session.updated",
      properties: { info: updated },
    },
  }
  stream!.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`))
  await waitFor(() => heading() === "Generated title", () => `h1 still "${heading()}"`)
  // 标题更新不能替换 session 视图的 keyed row，编辑框必须还是同一个节点。
  expect(document.querySelector('textarea[data-slot="draft"]') === editor).toBe(true)

  // 项目根直达工作台后，最近会话行由顶部灵动岛的历史分组承接。路由切走会话会
  // 关掉已开的面板，所以这里直接点击当前节点（Solid 事件走 document 委托），
  // 面板被关就再点开，直到行上出现新标题。
  go("#code/proj_nav")
  await waitFor(
    () => {
      if (!document.querySelector("[data-slot=island-search]"))
        document.querySelector<HTMLButtonElement>('[data-island-tab="idle"]')?.click()
      return (document.querySelector('[data-session-id="ses_alpha"]')?.textContent ?? "").includes("Generated title")
    },
    () => {
      const section = document.querySelector(".workbench-island-popover")
      return `island row: pane=${section?.getAttribute("data-pane")} rows=${
        document.querySelectorAll(".workbench-island-row").length
      } body="${section?.textContent?.slice(0, 120)}"`
    },
  )
})

test("a saved draft below a project remains reachable outside the recent window", async () => {
  const directory = companion.directory
  const old = {
    id: "ses_saved",
    companionID: companion.id,
    directory,
    mode: "chat",
    title: "Saved draft",
    time: { created: 1, updated: 1 },
  }
  const foreign = { ...old, id: "ses_moved", companionID: "comp_other" }
  for (const row of [old, foreign]) {
    localStorage.setItem(`RedCode.gui-v2.reader.draft.v1:${JSON.stringify([serverKey, directory, row.id])}`, "unsent")
  }
  const client = clientFor((url) => {
    if (url.pathname === "/project") return Response.json([project])
    if (url.pathname === "/companion") return Response.json([companion])
    if (url.pathname === "/experimental/session")
      return Response.json(
        Array.from({ length: 100 }, (_, i) => ({
          id: `ses_recent_${i}`,
          companionID: companion.id,
          directory,
          mode: "chat",
          title: `Recent ${i}`,
          time: createdAt,
        })),
      )
    if (url.pathname === `/session/${old.id}`) return Response.json(old)
    if (url.pathname === `/session/${foreign.id}`) return Response.json(foreign)
    return emptyFallback(url)
  })
  resetHash("#chat/comp_nav")
  renderShell(client)
  await waitFor(() => !!document.querySelector('[data-draft-session-id="ses_saved"]'))
  expect(document.querySelectorAll("[data-session-id]").length).toBe(100)
  expect(document.querySelectorAll("[data-draft-session-id]").length).toBe(1)
  expect(document.querySelector('[data-session-id="ses_saved"]') === null).toBe(true)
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

function desktopPet() {
  const updates: Array<DesktopPetSnapshot | null> = []
  const closed = new Set<() => void>()
  let activations = 0
  const bridge: DesktopPetBridge = {
    activate: () => activations++,
    update: async (snapshot) => {
      updates.push(structuredClone(snapshot))
      return true
    },
    onClosed: (listener) => {
      closed.add(listener)
      return () => closed.delete(listener)
    },
  }
  return { bridge, updates, closed, activations: () => activations, latest: () => updates.at(-1) }
}

test("desktop pet publishes before connecting, then follows the reader on the shared stream", async () => {
  const pet = desktopPet()
  const connection = Promise.withResolvers<ReturnType<typeof clientFor>>()
  const streams: ReadableStreamDefaultController<Uint8Array>[] = []
  cleanups.push(render(() => (
    <GuiV2Shell desktopPet={pet.bridge} connect={() => connection.promise} serverKey={serverKey} />
  ), document.body))
  await waitFor(() => pet.latest()?.kind === "idle")
  expect(pet.activations()).toBeGreaterThan(0)
  expect(document.querySelector(".pet-layer")).toBeNull()
  connection.resolve(clientFor((url) => {
    if (url.pathname === "/global/event")
      return new Response(new ReadableStream<Uint8Array>({ start(controller) { streams.push(controller) } }), {
        headers: { "Content-Type": "text/event-stream" },
      })
    if (url.pathname === "/project") return Response.json([project])
    if (url.pathname === "/session") return Response.json(sessions)
    if (url.pathname === "/session/ses_alpha") return Response.json(sessions[0])
    if (url.pathname === "/session/status") return Response.json({ ses_alpha: { type: "busy" } })
    return emptyFallback(url)
  }))
  go("#code/proj_nav/ses_alpha")
  await waitFor(() => !!document.querySelector('textarea[data-slot="draft"]') && pet.latest()?.kind === "thinking")
  expect(streams).toHaveLength(1)
  const send = (type: string, properties: unknown) => {
    const event = { directory: project.worktree, payload: { type, properties } }
    streams[0]!.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`))
  }
  const count = pet.activations()
  for (const close of pet.closed) close()
  send("permission.asked", { id: "per_beta", sessionID: "ses_beta", permission: "edit", patterns: [], always: [], metadata: {} })
  send("message.part.updated", { part: { type: "tool", tool: "edit", sessionID: "ses_alpha", state: { status: "running" } } })
  await waitFor(() => pet.latest()?.kind === "coding")
  expect(Object.keys(pet.latest()!).sort()).toEqual(["behavior", "kind", "outfit"])
  expect(pet.activations()).toBe(count)
  expect(document.querySelector(".pet-layer")).toBeNull()
  go("#code/proj_nav/new")
  await waitFor(() => pet.activations() > count && pet.latest()?.kind === "permission")
  cleanups.pop()!()
  expect(pet.closed.size).toBe(0)
  expect(pet.latest()).toBeNull()
})

test("Token Baby opens in General and only the local submission carries an input marker", async () => {
  const pet = desktopPet()
  let record: Baby | null = null
  const watchers = new Set<() => void>()
  pet.bridge.baby = {
    read: async () => record,
    change: async (action) => record = teachBaby(record, action, Date.now()),
    onChange: (fn) => {
      watchers.add(fn)
      return () => watchers.delete(fn)
    },
  }
  const submissions: (string | null)[] = []
  const client = clientFor((url, request) => {
    if (url.pathname === "/global/event") return openStream(url)
    if (url.pathname === "/project") return Response.json([project])
    if (url.pathname === "/session") return Response.json(sessions)
    if (url.pathname === "/session/ses_alpha") return Response.json(sessions[0])
    if (url.pathname === "/session/ses_alpha/prompt_async") {
      submissions.push(request.headers.get("x-redspace-input"))
      return new Response(null, { status: 204 })
    }
    return emptyFallback(url)
  })
  for (const key of ["desktop:local", "remote:test"]) {
    resetHash("#code/proj_nav/ses_alpha")
    cleanups.push(render(() => <GuiV2Shell desktopPet={pet.bridge} connect={async () => client} serverKey={key} />, document.body))
    const editor = () => document.querySelector<HTMLTextAreaElement>('textarea[data-slot="draft"]')
    await waitFor(() => !!editor() && pet.latest()?.kind === "idle")
    const count = submissions.length
    editor()!.value = "A normal local draft"
    editor()!.dispatchEvent(new Event("input", { bubbles: true }))
    document.querySelector<HTMLButtonElement>('[data-action="send-message"]')!.click()
    await waitFor(() => submissions.length > count)
    if (key === "desktop:local") {
      window.dispatchEvent(new CustomEvent("gui-v2:settings", { detail: { section: "general" } }))
      const click = (selector: string) => document.querySelector<HTMLButtonElement>(selector)?.click()
      await waitFor(() => !!document.querySelector(".bean-entry"))
      click(".bean-entry")
      await waitFor(() => !!document.querySelector(".bean-primary"))
      click(".bean-primary")
      await waitFor(() => !!document.querySelector(".bean-profile progress"))
      expect(await pet.bridge.baby.read()).toMatchObject({ warmth: 0, bond: 0 })
    }
    cleanups.pop()!()
    expect(watchers.size).toBe(0)
  }
  expect(submissions).toEqual(["desktop", null])
})

test("the saved desktop pet opt-out suppresses startup until re-enabled in General", async () => {
  // localStorage.clear() alone leaves the persistence layer's fallback cache intact.
  cleanups.push(() => removePersisted({ key: "settings.v3" }))
  localStorage.setItem("settings.v3", JSON.stringify({ general: { petEnabled: false, petBehavior: { coffeeChance: 0 } } }))
  const pet = desktopPet()
  const client = clientFor((url) => url.pathname === "/global/event" ? openStream(url) : emptyFallback(url))
  cleanups.push(render(() => (
    <GuiV2Shell desktopPet={pet.bridge} connect={async () => client} serverKey={serverKey} />
  ), document.body))
  await waitFor(() => pet.latest() === null)
  expect(pet.updates).toEqual([null])
  expect(pet.activations()).toBe(0)
  window.dispatchEvent(new CustomEvent("gui-v2:settings", { detail: { section: "general" } }))
  const toggle = () => document.querySelector<HTMLInputElement>('[data-action="settings-desktop-pet"]')!
  await waitFor(() => !!toggle())
  expect(toggle().checked).toBe(false)
  toggle().click()
  await waitFor(() => pet.latest()?.kind === "idle")
  expect(pet.latest()?.behavior.coffeeChance).toBe(0)
  expect(pet.activations()).toBeGreaterThan(0)
  toggle().click()
  await waitFor(() => pet.latest() === null)
  expect(JSON.parse(localStorage.getItem("settings.v3")!).general.petEnabled).toBe(false)
})

function panelState() {
  return document.querySelector("main .gui-v2-panel")?.getAttribute("data-state")
}

test("desktop recovery replaces the transport without replacing the reader or replaying its draft", async () => {
  const streams: AbortSignal[] = []
  let posts = 0
  const client = clientFor((url, request) => {
    if (request.method === "POST" && url.pathname.startsWith("/session")) posts++
    if (url.pathname === "/global/event") {
      streams.push(request.signal)
      return openStream(url)
    }
    if (url.pathname === "/project") return Response.json([project])
    if (url.pathname === "/session/ses_alpha") return Response.json(sessions[0])
    if (url.pathname.endsWith("/changes"))
      return Response.json({ latest: 0, oldest: null, cursor: 0, changes: [], hasMore: false, reset: false })
    return emptyFallback(url)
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
    if (url.pathname === "/experimental/session") return emptyFallback(url)
    return emptyFallback(url)
  })
  resetHash("#code")
  renderShell(client)
  await waitFor(() => (homeProject()?.textContent ?? "").includes("Nav project"))
  go("#chat")
  await waitFor(() => !!document.querySelector(`[data-entry-id="${companion.id}"]`))
  expect(projectReads).toBe(1)

  go("#code")
  // 刷新还没回来：目录面板保持旧快照的 refreshing，不退成清空的 loading。
  // 首页子区域（用量/看板）各有自己的加载态，不能拿来判断目录是否被清空。
  expect(panelState()).toBe("refreshing")
  await waitFor(() => (homeProject()?.textContent ?? "").includes("Nav project"))
  expect(document.querySelector('main .gui-v2-panel')?.getAttribute("data-state")).toBe("refreshing")
  await waitFor(() => projectReads === 2)

  // 刷新失败：列表还在，失败与重试只出现在它上方。
  fail()
  await waitFor(() => panelState() === "stale")
  await waitFor(() => (homeProject()?.textContent ?? "").includes("Nav project"))
  // 目录面板自己的空状态才说明快照被清空；reader 的新会话欢迎也有 data-state=empty，
  // 不能拿整片 main 当判据。
  expect(document.querySelector('main .gui-v2-panel > [data-state="empty"]') === null).toBe(true)
  document.querySelector<HTMLButtonElement>('main [data-action="retry"]')!.click()
  await waitFor(() => projectReads === 3)
  release()
  await waitFor(() => panelState() === "ready")
  expect(document.querySelector('main [data-action="retry"]') === null).toBe(true)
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
    return emptyFallback(url)
  })
  resetHash("#code")
  renderShell(client)
  await waitFor(() => (homeProject()?.textContent ?? "").includes("Nav project"))
  go("#chat")
  await waitFor(() => !!document.querySelector(`[data-entry-id="${companion.id}"]`))

  go("#code/proj_gone/ses_gone")
  // 快照里没有它，但刷新还没确认：不能直接判成已删除。
  await waitFor(() => panelState() === "refreshing" && projectReads === 2)
  expect(document.querySelector('main .gui-v2-panel [role="alert"]') === null).toBe(true)
  expect(document.querySelector('main .gui-v2-panel [data-action="retry"]') === null).toBe(true)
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
    return emptyFallback(url)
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
  const chatSessions = [
    { id: "ses_chat_a", companionID: companion.id, directory: companion.directory, mode: "chat", title: "Chat alpha", time: createdAt },
    { id: "ses_chat_b", companionID: companion.id, directory: companion.directory, mode: "chat", title: "Chat beta", time: createdAt },
  ]
  let holdLists = false
  const pending: Array<() => void> = []
  let railReads = 0
  const client = clientFor((url) => {
    if (url.pathname === "/global/event") return openStream(url)
    if (url.pathname === "/project") return Response.json([project])
    if (url.pathname === "/companion") return Response.json([companion])
    if (url.pathname === "/experimental/session" && url.searchParams.get("limit") === "12") {
      railReads++
      if (!holdLists) return Response.json(chatSessions)
      return new Promise<Response>((resolve) => {
        pending.push(() => resolve(Response.json(chatSessions)))
      })
    }
    if (url.pathname === "/experimental/session") return Response.json(chatSessions)
    if (url.pathname === "/session/ses_chat_a") return Response.json(chatSessions[0])
    if (url.pathname === "/session/ses_chat_b") return Response.json(chatSessions[1])
    return emptyFallback(url)
  })
  resetHash("#chat/comp_nav/ses_chat_a")
  renderShell(client)
  const toggle = () => document.querySelector<HTMLButtonElement>('[data-action="toggle-sidebar"]')!
  await waitFor(() => !!document.querySelector('[data-action="toggle-sidebar"]'))
  toggle().click()
  await waitFor(() => !!document.querySelector('[data-rail-session="ses_chat_b"]'))
  expect(railReads).toBe(1)
  const alpha = document.querySelector('[data-rail-session="ses_chat_a"]')
  const box = document.querySelector("[data-slot=rail-recents]")

  // 同一伙伴工作区内切会话：近期行不重取也不消失，只更新选中项。
  go("#chat/comp_nav/ses_chat_b")
  await waitFor(() => document.querySelector('[data-rail-session="ses_chat_b"]')?.getAttribute("aria-current") === "page")
  // DOM 节点只比身份：失败时不要把整个节点打进日志。
  expect(document.querySelector('[data-rail-session="ses_chat_a"]') === alpha).toBe(true)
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
  expect(recents()?.querySelector('[data-rail-session="ses_chat_a"]')?.textContent).toContain("Chat alpha")
  expect(recents()?.querySelector('[data-rail-session="ses_chat_b"]')?.getAttribute("aria-current")).toBe("page")
  const relinked = recents()?.querySelector('[data-rail-session="ses_chat_a"]')
  holdLists = false
  for (const resolve of pending.splice(0)) resolve()
  await waitFor(() => recents()?.getAttribute("aria-busy") === "false")
  // 刷新带回新一批 row 对象：链接按会话 ID 复用，不重建节点。
  expect(recents()?.querySelector('[data-rail-session="ses_chat_a"]') === relinked).toBe(true)
})

test("the header searches the project selected on Code home and releases its shortcut when leaving Code", async () => {
  const other = { id: "proj_other", worktree: "/workspace/other", name: "Other project" }
  const otherRow = {
    ...sessions[0],
    id: "ses_other",
    projectID: other.id,
    directory: other.worktree,
    title: "Other notes",
  }
  const client = clientFor((url) => {
    if (url.pathname === "/project") return Response.json([project, other])
    if (url.pathname === "/global/event") return openStream(url)
    if (url.pathname === "/session") return Response.json([...sessions, otherRow])
    if (url.pathname === "/session/status") return Response.json({})
    if (url.pathname === "/session/" + otherRow.id) return Response.json(otherRow)
    return emptyFallback(url)
  })
  renderShell(client)
  const islands = () => document.querySelectorAll(".gui-v2-header .workbench-island")
  const idle = () => document.querySelector<HTMLButtonElement>("[data-island-tab=idle]")
  const search = () => document.querySelector<HTMLInputElement>("[data-slot=island-search]")
  const shortcut = () => new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true })
  await waitFor(() => idle()?.querySelector("b")?.textContent === String(sessions.length))
  expect(islands()).toHaveLength(1)
  openHomeProjects()
  const option = () => document.querySelector<HTMLButtonElement>(`[data-home-project-id="${other.id}"]`)
  await waitFor(() => !!option())
  option()!.click()
  await waitFor(() => idle()?.querySelector("b")?.textContent === "1")
  document.dispatchEvent(shortcut())
  await waitFor(() => !!search() && document.activeElement === search())
  search()!.value = "notes"
  search()!.dispatchEvent(new Event("input", { bubbles: true }))
  const links = () =>
    Array.from(document.querySelectorAll(".workbench-island-row a"), (link) => link.getAttribute("href"))
  const href = `#code/${other.id}/${otherRow.id}`
  await waitFor(() => links().includes(href))
  expect(links()).toEqual([href])
  go(href)
  await waitFor(() => !search() && islands().length === 1)
  go(`#code/${other.id}`)
  await waitFor(() => !!document.querySelector('[data-workspace="code"]') && islands().length === 1)
  expect(document.dispatchEvent(shortcut())).toBe(false)
  await waitFor(() => !!search() && document.activeElement === search())
  const audio = document.querySelector("[data-slot=music-audio]")
  const globalIsland = islands()[0]
  go("#chat")
  await waitFor(() => !idle() && !!document.querySelector("[data-island-tab=music]"))
  expect(islands()).toHaveLength(1)
  expect(islands()[0]).toBe(globalIsland)
  expect(document.querySelector("[data-slot=music-audio]")).toBe(audio)
  expect(document.dispatchEvent(shortcut())).toBe(true)
})

test("the home drafts in the project it shows, keeps each project's text, and creates once in that directory", async () => {
  const alpha = { id: "proj_alpha", worktree: "/workspace/alpha", name: "Alpha project" }
  const beta = { id: "proj_beta", worktree: "/workspace/beta", name: "Beta project" }
  const created = {
    id: "ses_home_first",
    projectID: alpha.id,
    directory: alpha.worktree,
    mode: "code",
    title: "Home first",
    time: createdAt,
  }
  const creates: URL[] = []
  const prompts: Array<{ url: URL; body: { messageID: string; parts: Array<Record<string, unknown>> } }> = []
  const client = clientFor(async (url, request) => {
    if (url.pathname === "/global/event") return openStream(url)
    if (url.pathname === "/project") return Response.json([alpha, beta])
    if (url.pathname === "/session" && request.method === "POST") {
      creates.push(url)
      return Response.json(created)
    }
    if (url.pathname === `/session/${created.id}`) return Response.json(created)
    if (url.pathname === `/session/${created.id}/prompt_async`) {
      prompts.push({ url, body: await request.json() })
      return new Response(null, { status: 204 })
    }
    if (prompts.length && url.pathname === `/session/${created.id}/message/${prompts[0]!.body.messageID}`) {
      const sent = prompts[0]!.body
      return Response.json({
        info: { id: sent.messageID, role: "user", sessionID: created.id },
        parts: sent.parts.map((part) => ({ ...part, sessionID: created.id, messageID: sent.messageID })),
      })
    }
    return emptyFallback(url)
  })
  resetHash("#code")
  renderShell(client)
  await waitFor(() => (homeProject()?.textContent ?? "").includes("Alpha project"))
  const editor = () => document.querySelector<HTMLTextAreaElement>('textarea[data-slot="draft"]')
  await waitFor(() => !!editor())
  editor()!.value = "alpha draft"
  editor()!.dispatchEvent(new Event("input", { bubbles: true }))

  // 展开项目选择器：搜索只在展开后出现；行内按钮就地切换草稿的目标项目。
  openHomeProjects()
  await waitFor(() => !!document.querySelector('[data-slot="workspace-search"]'))
  const option = (id: string) => document.querySelector<HTMLButtonElement>(`[data-home-project-id="${id}"]`)
  expect(option(alpha.id)!.getAttribute("aria-pressed")).toBe("true")
  option(beta.id)!.click()
  await waitFor(() => (homeProject()?.textContent ?? "").includes("Beta project") && editor()?.value === "")
  expect(location.hash).toBe("#code")
  // 切到另一个项目不能把上一份草稿带过来；零 create 直到用户真的发送。
  editor()!.value = "beta draft"
  editor()!.dispatchEvent(new Event("input", { bubbles: true }))
  openHomeProjects()
  await waitFor(() => !!option(alpha.id))
  option(alpha.id)!.click()
  await waitFor(() => (homeProject()?.textContent ?? "").includes("Alpha project") && editor()?.value === "alpha draft")
  expect(creates).toHaveLength(0)
  expect(prompts).toHaveLength(0)

  document.querySelector<HTMLButtonElement>('[data-action="send-message"]')!.click()
  await waitFor(() => creates.length === 1)
  // 首发用的是首页当前项目的可写目录，而不是别的项目或 "/"。
  expect(creates[0]!.searchParams.get("directory")).toBe(alpha.worktree)
  await waitFor(() => prompts.length === 1)
  expect(prompts[0]!.url.searchParams.get("directory")).toBe(alpha.worktree)
  expect(prompts[0]!.body.parts[0]).toMatchObject({ type: "text", text: "alpha draft" })
  await waitFor(() => location.hash === `#code/${alpha.id}/${created.id}`)
  expect(mainMode()).toBe("code")
})

test("a malformed deep link falls back to the Code home and keeps the stored place untouched", async () => {
  localStorage.setItem(placeKey(serverKey), JSON.stringify({ mode: "chat", ownerID: companion.id }))
  const reads: string[] = []
  const client = clientFor((url) => {
    reads.push(url.pathname)
    if (url.pathname === "/project") return Response.json([project])
    if (url.pathname === "/companion") return Response.json([companion])
    return emptyFallback(url)
  })
  resetHash("#code/proj_nav/%E0%A4%A")
  renderShell(client)
  await waitFor(() => !!homeProject() && !!document.querySelector('[data-action="continue-last"]'))
  // 解析失败的 ID 不是显式工作区：停在 Code 首页，不读也不覆盖任何上次位置。
  expect(mainMode()).toBe("code")
  expect(document.querySelector("main .gui-v2-crumbs") === null).toBe(true)
  expect(reads.some((path) => path.includes("proj_nav"))).toBe(false)
  expect(stored(serverKey)).toEqual({ mode: "chat", ownerID: companion.id })
})
