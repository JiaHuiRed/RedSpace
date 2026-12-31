import { afterEach, expect, test } from "bun:test"
import type {
  Event as SdkEvent,
  OpencodeClient,
  PermissionRequest,
  QuestionRequest,
  Session,
  SessionStatus,
} from "@redcode-ai/sdk/v2/client"
import { createSignal } from "solid-js"
import { render } from "solid-js/web"
import { WorkbenchSessionIsland } from "./workbench-session-island"
import { workbenchLabels } from "./workbench-home-data"
import { guiV2Locale } from "./strings"

const directory = "D:/workbench-board"
const projectID = "proj_1"
const labels = workbenchLabels(guiV2Locale)
const cleanups: Array<() => void> = []

afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose()
  document.body.replaceChildren()
  localStorage.clear()
})

function session(id: string, title: string, overrides: Partial<Session> = {}): Session {
  return { id, projectID, directory, title, time: { created: 1, updated: 2 }, ...overrides } as Session
}

function permission(id: string, sessionID: string): PermissionRequest {
  return { id, sessionID, permission: "bash", patterns: [], metadata: {}, always: [] }
}

function question(id: string, sessionID: string): QuestionRequest {
  return {
    id, sessionID,
    questions: [{ header: "Q", question: "Continue?", options: [{ label: "Yes", description: "" }] }],
  } as QuestionRequest
}

function createStream() {
  const queue: { payload: SdkEvent; directory?: string }[] = []
  let notify: (() => void) | undefined
  let closed = false
  const stream = (async function* () {
    while (!closed) {
      if (!queue.length) {
        await new Promise<void>((resolve) => (notify = resolve))
        continue
      }
      yield queue.shift()!
    }
  })()
  return {
    response: { stream },
    push(payload: SdkEvent, directory?: string) {
      queue.push({ payload, directory })
      notify?.()
      notify = undefined
    },
    close() {
      closed = true
      notify?.()
      notify = undefined
    },
  }
}

function createIslandClient(
  input: {
    sessions?: Session[]
    archived?: Session[]
    statuses?: Record<string, SessionStatus>
    permissions?: PermissionRequest[]
    questions?: QuestionRequest[]
  } = {},
) {
  const calls = {
    list: [] as unknown[], experimentalList: [] as unknown[], archivedList: [] as unknown[],
    status: [] as unknown[], permission: [] as unknown[], question: [] as unknown[], update: [] as unknown[],
    events: 0,
  }
  const stream = createStream()
  const client = {
    session: {
      list: async (params: { archivedOnly?: boolean }) => {
        if (params.archivedOnly) {
          calls.archivedList.push(params)
          return { data: input.archived ?? [] }
        }
        calls.list.push(params)
        return { data: input.sessions ?? [] }
      },
      status: async (params: unknown) => {
        calls.status.push(params)
        return { data: input.statuses ?? {} }
      },
      update: async (params: unknown) => {
        calls.update.push(params)
        return { data: {} }
      },
    },
    experimental: {
      session: {
        list: async (params: unknown) => {
          calls.experimentalList.push(params)
          return { data: input.archived ?? [] }
        },
      },
    },
    permission: {
      list: async (params: unknown) => {
        calls.permission.push(params)
        return { data: input.permissions ?? [] }
      },
    },
    question: {
      list: async (params: unknown) => {
        calls.question.push(params)
        return { data: input.questions ?? [] }
      },
    },
    global: {
      event: async (options?: { signal?: AbortSignal }) => {
        calls.events++
        options?.signal?.addEventListener("abort", () => stream.close(), { once: true })
        return stream.response
      },
    },
  } as unknown as OpencodeClient
  return { client, calls, stream }
}

function emptyStream() {
  const stream = (async function* () {
    await new Promise<void>(() => {})
  })()
  return { stream }
}

async function waitFor(check: () => boolean, label = "UI state") {
  const limit = Date.now() + 3000
  while (!check()) {
    if (Date.now() >= limit) throw Error(`Expected ${label} did not arrive`)
    await Bun.sleep(5)
  }
}

const mount = (client: OpencodeClient, project = projectID) =>
  cleanups.push(
    render(
      () => <WorkbenchSessionIsland preload client={client} directory={directory} projectID={project} />,
      document.body,
    ),
  )

function statusOf(id: string) {
  return document.querySelector(`.workbench-island-row[data-session-id="${id}"] [data-slot=island-row-status]`)
    ?.textContent
}

function setSearch(value: string) {
  const input = document.querySelector<HTMLInputElement>("[data-slot=island-search]")!
  input.value = value
  input.dispatchEvent(new Event("input", { bubbles: true }))
}

test("working includes pending and retrying sessions exactly once, with pending sessions first", async () => {
  const idle = session("ses_idle", "Idle session")
  const busy = session("ses_busy", "Working session", { time: { created: 1, updated: 3 } })
  const waiting = session("ses_wait", "Waiting session", { time: { created: 1, updated: 1 } })
  const retrying = session("ses_retry", "Retrying session", { time: { created: 1, updated: 4 } })
  const { client } = createIslandClient({
    sessions: [idle, busy, waiting, retrying],
    statuses: {
      ses_busy: { type: "busy" }, ses_wait: { type: "busy" },
      ses_retry: { type: "retry", attempt: 1, message: "retrying", next: Date.now() + 1000 },
    },
    permissions: [permission("per_1", "ses_wait")],
  })
  mount(client)

  await waitFor(() => islandTab("working").querySelector("b")?.textContent === "3")
  expect(document.querySelector(".workbench-island-row")).toBeNull()
  hoverTab("working")
  const working = document.querySelectorAll<HTMLElement>("[data-collection=working] .workbench-island-row")
  expect(Array.from(working, (el) => el.dataset.sessionId)).toEqual(["ses_wait", "ses_retry", "ses_busy"])
  expect(statusOf("ses_retry")).toBe(labels.retrying)
  expect(statusOf("ses_wait")).toBe(labels.awaitingApproval)
  hoverTab("idle")
  expect(document.querySelector('[data-collection="idle"] [data-session-id="ses_idle"]')).not.toBeNull()
  expect(document.querySelector<HTMLAnchorElement>('[data-session-id="ses_idle"] a')?.getAttribute("href")).toBe(
    "#code/proj_1/ses_idle",
  )
})

test("Chat session groups link only to the selected companion's conversations in this directory", async () => {
  const companion = "companion_fish"
  const chat = { mode: "chat" as const, companionID: companion }
  const conversations = [
    session("live", "Live", chat),
    session("stored", "Stored", { ...chat, time: { created: 1, updated: 2, archived: 3 } }),
    session("other", "Another companion", { ...chat, companionID: "companion_other" }),
    session("different", "Different directory", { ...chat, directory: directory + "/different" }),
    session("code", "Code"),
  ]
  const { client, calls } = createIslandClient({ archived: conversations })
  cleanups.push(
    render(
      () => <WorkbenchSessionIsland mode="chat" preload client={client} projectID={companion} directory={directory} />,
      document.body,
    ),
  )
  await waitFor(() => islandTab("idle").querySelector("b")?.textContent === "1")
  hoverTab("idle")
  expect(document.querySelector(".workbench-island-row a")?.getAttribute("href")).toBe("#chat/companion_fish/live")
  hoverTab("archived")
  await waitFor(() => islandTab("archived").querySelector("b")?.textContent === "1")
  expect(document.querySelector(".workbench-island-row a")?.getAttribute("href")).toBe("#chat/companion_fish/stored")
  expect(calls.list).toHaveLength(0)
  expect(calls.experimentalList[0]).toMatchObject({
    directory, mode: "chat", companionID: companion, withUserMessages: true,
  })
})

test("a title search spans all three collections, preserves counts and uses one archive snapshot", async () => {
  const archived = session("ses_old", "Review notes", { time: { created: 1, updated: 2, archived: 10 } })
  const { client, calls } = createIslandClient({
    sessions: [
      session("ses_busy", "REView patch"),
      session("ses_idle", "Review result"),
      session("ses_other", "Notes"),
    ],
    archived: [archived], statuses: { ses_busy: { type: "busy" } },
  })
  mount(client)
  hoverTab("working")
  await waitFor(() => !!document.querySelector('[data-session-id="ses_busy"]'))
  expect(calls.archivedList).toHaveLength(0)
  setSearch("  REview  ")
  await waitFor(() => !!document.querySelector("[data-collection=archived] [data-session-id=ses_old]"))
  expect(
    Array.from(document.querySelectorAll<HTMLElement>(".workbench-island-row"), (row) => row.dataset.sessionId),
  ).toEqual(["ses_busy", "ses_idle", "ses_old"])
  expect(islandTab("idle").querySelector("b")?.textContent).toBe("2")
  setSearch("absent")
  expect(document.querySelector(".workbench-island-message")?.textContent).toBe(labels.noMatches)
  setSearch("")
  expect(document.querySelectorAll(".workbench-island-row")).toHaveLength(1)
  expect(calls.archivedList).toHaveLength(1)
  expect(calls.list).toHaveLength(1)
})

test("the search shortcut restores the draft focus and respects IME composition", async () => {
  const { client } = createIslandClient({ sessions: [session("ses_one", "One")] })
  const draft = document.createElement("textarea")
  document.body.append(draft)
  mount(client)
  draft.focus()
  draft.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true }))
  const input = document.querySelector<HTMLInputElement>("[data-slot=island-search]")!
  expect(document.activeElement).toBe(input)
  setSearch("One")
  await waitFor(() => !!document.querySelector(".workbench-island-row a"))
  const link = document.querySelector<HTMLAnchorElement>(".workbench-island-row a")!
  let followed = 0
  link.addEventListener("click", (event) => {
    event.preventDefault()
    followed++
  })
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }))
  expect(followed).toBe(0)
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
  expect(followed).toBe(1)
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
  expect(input.value).toBe("")
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
  expect(document.querySelector(".workbench-island-popover")).toBeNull()
  expect(document.activeElement).toBe(draft)
})

test("the island follows live work and multiple outstanding requests without a second list read", async () => {
  const { client, calls, stream } = createIslandClient({
    sessions: [session("ses_active", "Review"), session("ses_wait", "Waiting"), session("ses_idle", "Notes")],
    statuses: { ses_active: { type: "busy" } }, questions: [question("q_1", "ses_wait")],
  })
  mount(client)
  const trigger = () => islandTab("working")
  await waitFor(() => trigger().querySelector("b")?.textContent === "2")
  hoverTab("working")
  const links = () => Array.from(document.querySelectorAll<HTMLAnchorElement>(".workbench-island-list a"))
  expect(links().map((link) => link.hash)).toEqual(["#code/proj_1/ses_wait", "#code/proj_1/ses_active"])
  const details = () => links().map((link) => link.querySelector("small")?.textContent)
  expect(details()).toEqual([labels.awaitingAnswer, labels.running])
  stream.push({ id: "ask", type: "permission.asked", properties: permission("p_1", "ses_wait") } as SdkEvent)
  await waitFor(() => details()[0] === labels.awaitingBoth)
  expect(links()).toHaveLength(2)
  stream.push({
    id: "reply", type: "question.replied",
    properties: { sessionID: "ses_wait", requestID: "q_1", answers: [] },
  } as SdkEvent)
  await waitFor(() => details()[0] === labels.awaitingApproval)
  stream.push({
    id: "approve", type: "permission.replied",
    properties: { sessionID: "ses_wait", requestID: "p_1", reply: "once" },
  } as SdkEvent)
  await waitFor(() => links().length === 1)
  stream.push({ id: "done", type: "session.idle", properties: { sessionID: "ses_active" } } as SdkEvent)
  await waitFor(() => trigger()?.querySelector("b")?.textContent === "0")
  expect(document.querySelectorAll("[data-island-tab]")).toHaveLength(3)
  expect(links()).toHaveLength(0)
  expect(calls.list).toHaveLength(1)
})

function islandTab(group: string) {
  return document.querySelector<HTMLButtonElement>(`[data-island-tab="${group}"]`)!
}

function hoverTab(group: string) {
  islandTab(group).dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }))
}

test("hover browses all loaded history and reuses the archive for inline actions", async () => {
  const history = Array.from({ length: 12 }, (_, n) => session(`ses_${n}`, `History ${n}`))
  const old = session("ses_old", "Archived", { time: { created: 1, updated: 2, archived: 10 } })
  const { client, calls } = createIslandClient({ sessions: history, archived: [old] })
  mount(client)
  await waitFor(() => islandTab("idle")?.querySelector("b")?.textContent === "12")
  expect(document.querySelector(".workbench-island-list")).toBeNull()
  hoverTab("idle")
  expect(document.querySelectorAll(".workbench-island-row")).toHaveLength(12)
  expect(calls.archivedList).toHaveLength(0)
  hoverTab("archived")
  await waitFor(() => !!document.querySelector(".workbench-island-row[data-session-id=ses_old]"))
  hoverTab("idle")
  document.querySelector<HTMLButtonElement>(".workbench-island-row[data-session-id=ses_0] [data-action=island-archive]")!.click()
  await waitFor(() => islandTab("idle").querySelector("b")?.textContent === "11")
  hoverTab("archived")
  expect(document.querySelector(".workbench-island-row[data-session-id=ses_0] a")?.getAttribute("href")).toBe(
    "#code/proj_1/ses_0",
  )
  document
    .querySelector<HTMLButtonElement>(".workbench-island-row[data-session-id=ses_0] [data-action=island-restore]")!
    .click()
  await waitFor(() => islandTab("idle").querySelector("b")?.textContent === "12")
  expect(islandTab("archived").getAttribute("aria-expanded")).toBe("true")
  expect(calls.update[1]).toMatchObject({ sessionID: "ses_0", directory, unarchive: true })
  expect(document.querySelectorAll(".workbench-island-row")).toHaveLength(1)
  expect(calls.archivedList).toHaveLength(1)
  expect(calls.list).toHaveLength(1)
})

test("an open archive picks up a newly resolved worktree and restores in the original directory", async () => {
  const sibling = "D:/other-worktree"
  const old = session("ses_old", "From another tree", {
    directory: sibling, time: { created: 1, updated: 2, archived: 3 },
  })
  const { client, calls } = createIslandClient()
  const original = client.session.list
  let archiveReads = 0
  Object.assign(client.session, {
    list: (params: { archivedOnly?: boolean }, options: unknown) =>
      params.archivedOnly
        ? Promise.resolve({ data: ++archiveReads > 1 ? [old] : [] })
        : original(params, options as never),
  })
  const [trees, setTrees] = createSignal<string[]>([])
  cleanups.push(
    render(
      () => (
        <WorkbenchSessionIsland client={client} directory={directory} directories={trees()} projectID={projectID} />
      ),
      document.body,
    ),
  )
  hoverTab("archived")
  await waitFor(() => islandTab("archived").querySelector("b")?.textContent === "0")
  setTrees([sibling])
  await waitFor(() => !!document.querySelector("[data-action=island-restore]"))
  document.querySelector<HTMLButtonElement>("[data-action=island-restore]")!.click()
  await waitFor(() => islandTab("idle").querySelector("b")?.textContent === "1")
  expect(calls.update[0]).toMatchObject({ directory: sibling, sessionID: old.id, unarchive: true })
})

test("the reader switcher waits for interaction and keeps the same project snapshot across conversations", async () => {
  const { client, calls } = createIslandClient({ sessions: [session("ses_a", "A"), session("ses_b", "B")] })
  const [current, setCurrent] = createSignal("ses_a")
  cleanups.push(
    render(
      () => (
        <WorkbenchSessionIsland
          client={client}
          directory={directory}
          projectID={projectID}
          currentSessionID={current()}
        />
      ),
      document.body,
    ),
  )
  expect(calls.list).toHaveLength(0)
  expect(calls.events).toBe(0)
  hoverTab("idle")
  await waitFor(() => !!document.querySelector('.workbench-island-row a[aria-current="page"]'))
  setCurrent("ses_b")
  expect(document.querySelector(".workbench-island-popover")).toBeNull()
  hoverTab("idle")
  expect(document.querySelector('.workbench-island-row a[aria-current="page"]')?.getAttribute("href")).toBe(
    "#code/proj_1/ses_b",
  )
  expect(calls.list).toHaveLength(1)
  expect(calls.events).toBe(1)
})

test("archive snapshots preserve newer events and never leak rows after a project switch", async () => {
  const first = Promise.withResolvers<{ data: Session[] }>()
  const second = Promise.withResolvers<{ data: Session[] }>()
  const { client, stream } = createIslandClient()
  let reads = 0
  const original = client.session.list
  Object.assign(client.session, {
    list: (params: { archivedOnly?: boolean }, options: unknown) =>
      params.archivedOnly ? (++reads === 1 ? first.promise : second.promise) : original(params, options as never),
  })
  const [project, setProject] = createSignal(projectID)
  cleanups.push(
    render(
      () => <WorkbenchSessionIsland preload client={client} directory={directory} projectID={project()} />,
      document.body,
    ),
  )
  hoverTab("archived")
  const old = session("ses_old", "Archived", { time: { created: 1, updated: 1, archived: 1 } })
  stream.push({ id: "archived", type: "session.updated", properties: { info: old, sessionID: old.id } })
  await Bun.sleep(25)
  first.resolve({ data: [] })
  await waitFor(() => !!document.querySelector(".workbench-island-row[data-session-id=ses_old]"))
  stream.push({ id: "connect", type: "server.connected", properties: {} })
  await waitFor(() => reads === 2)
  setProject("proj_2")
  second.resolve({ data: [old] })
  await Bun.sleep(10)
  expect(document.querySelector(".workbench-island-popover")).toBeNull()
  hoverTab("archived")
  await waitFor(() => islandTab("archived").querySelector("b")?.textContent === "0")
  expect(document.querySelector("[data-session-id=ses_old]")).toBeNull()
})

test("archiving removes the session through session.update with the session directory", async () => {
  const { client, calls } = createIslandClient({ sessions: [session("ses_live", "Live")] })
  mount(client)
  hoverTab("idle")
  await waitFor(() => !!document.querySelector('[data-session-id="ses_live"]'))

  document.querySelector<HTMLButtonElement>('[data-session-id="ses_live"] [data-action="island-archive"]')!.click()
  await waitFor(() => !document.querySelector('[data-session-id="ses_live"]'))

  const update = calls.update[0] as { sessionID: string; directory: string; time?: { archived?: number } }
  expect(update.sessionID).toBe("ses_live")
  expect(update.directory).toBe(directory)
  expect(typeof update.time?.archived).toBe("number")
})

test("archived view loads archivedOnly and unarchives through session.update", async () => {
  const old = session("ses_old", "Archived", { time: { created: 1, updated: 2, archived: 10 } })
  const { client, calls } = createIslandClient({ sessions: [session("ses_live", "Live")], archived: [old] })
  mount(client)
  hoverTab("idle")
  await waitFor(() => !!document.querySelector('[data-session-id="ses_live"]'))

  hoverTab("archived")
  await waitFor(() => !!document.querySelector('[data-session-id="ses_old"]'))
  expect(calls.archivedList[0]).toMatchObject({ archivedOnly: true, mode: "code", directory })
  expect(document.querySelector(".workbench-island-list [data-collection]")?.getAttribute("data-collection")).toBe(
    "archived",
  )

  document.querySelector<HTMLButtonElement>('[data-session-id="ses_old"] [data-action="island-restore"]')!.click()
  await waitFor(() => !document.querySelector('[data-session-id="ses_old"]'))
  expect(calls.update[0]).toMatchObject({ sessionID: "ses_old", directory, unarchive: true })
})

test("one SSE stream drives lane moves without re-reading the table", async () => {
  const { client, calls, stream } = createIslandClient({ sessions: [session("ses_1", "One")] })
  mount(client)
  hoverTab("idle")
  await waitFor(() => !!document.querySelector('[data-session-id="ses_1"]'))
  expect(calls.events).toBe(1)
  const lists = calls.list.length

  stream.push({
    id: "evt_status", type: "session.status", properties: { sessionID: "ses_1", status: { type: "busy" } },
  } as SdkEvent)
  hoverTab("working")
  await waitFor(() => !!document.querySelector('[data-collection="working"] [data-session-id="ses_1"]'), "working lane")

  // token 级事件不得触发整表重读。
  stream.push({
    id: "evt_message", type: "message.part.updated",
    properties: { sessionID: "ses_1", part: {}, time: Date.now() },
  } as unknown as SdkEvent)
  await Bun.sleep(20)
  expect(calls.list).toHaveLength(lists)

  stream.push({ id: "evt_permission", type: "permission.asked", properties: permission("per_1", "ses_1") } as SdkEvent)
  await waitFor(() => statusOf("ses_1") === labels.awaitingApproval, "approval label")

  stream.push({
    id: "evt_replied", type: "permission.replied",
    properties: { sessionID: "ses_1", requestID: "per_1", reply: "once" },
  } as SdkEvent)
  await waitFor(() => statusOf("ses_1") === labels.running, "approval cleared")
  expect(document.querySelector('[data-collection="working"] [data-session-id="ses_1"]')).not.toBeNull()
})

test("question.asked and question.replied move the same way", async () => {
  const { client, stream } = createIslandClient({ sessions: [session("ses_1", "One")] })
  mount(client)
  hoverTab("idle")
  await waitFor(() => !!document.querySelector('[data-session-id="ses_1"]'))

  stream.push({ id: "evt_question", type: "question.asked", properties: question("q_1", "ses_1") } as SdkEvent)
  hoverTab("working")
  await waitFor(() => statusOf("ses_1") === labels.awaitingAnswer, "pending question")
  expect(document.querySelector('[data-collection="working"] [data-session-id="ses_1"]')).not.toBeNull()

  stream.push({
    id: "evt_question_replied", type: "question.replied",
    properties: { sessionID: "ses_1", requestID: "q_1", answers: [["Yes"]] },
  } as SdkEvent)
  hoverTab("idle")
  await waitFor(() => !!document.querySelector('[data-collection="idle"] [data-session-id="ses_1"]'), "back to idle")
})

test("a session stays working until its last pending permission is answered", async () => {
  const { client, stream } = createIslandClient({
    sessions: [session("ses_1", "One")],
    permissions: [permission("per_1", "ses_1"), permission("per_2", "ses_1")],
  })
  mount(client)
  hoverTab("working")
  await waitFor(() => statusOf("ses_1") === labels.awaitingApproval, "initial pending approval")

  stream.push({
    id: "evt_reply_one", type: "permission.replied",
    properties: { sessionID: "ses_1", requestID: "per_1", reply: "once" },
  } as SdkEvent)
  await Bun.sleep(40)
  expect(statusOf("ses_1")).toBe(labels.awaitingApproval)

  stream.push({
    id: "evt_reply_two", type: "permission.replied",
    properties: { sessionID: "ses_1", requestID: "per_2", reply: "once" },
  } as SdkEvent)
  hoverTab("idle")
  await waitFor(
    () => !!document.querySelector('[data-collection="idle"] [data-session-id="ses_1"]'),
    "returns to history",
  )
})

test("initial snapshot and live replies roll a sibling worktree's child activity up to the root", async () => {
  const sibling = "D:/other-worktree"
  const root = session("ses_root", "Root task")
  const child = session("ses_child", "Child task", { directory: sibling, parentID: root.id })
  const stream = createStream()
  const client = {
    session: {
      list: async () => ({ data: [root] }),
      get: async ({ sessionID }: { sessionID: string }) => ({ data: sessionID === child.id ? child : root }),
      status: async (params: { directory: string }) => ({
        data: params.directory === sibling ? { [child.id]: { type: "busy" } } : {},
      }),
    },
    permission: {
      list: async (params: { directory: string }) => ({
        data: params.directory === sibling ? [permission("per_child", child.id)] : [],
      }),
    },
    question: { list: async () => ({ data: [] }) },
    global: {
      event: async (options?: { signal?: AbortSignal }) => {
        options?.signal?.addEventListener("abort", () => stream.close(), { once: true })
        return stream.response
      },
    },
  } as unknown as OpencodeClient
  cleanups.push(
    render(
      () => (
        <WorkbenchSessionIsland
          preload
          client={client}
          projectID={projectID}
          directory={directory}
          directories={[sibling]}
        />
      ),
      document.body,
    ),
  )
  hoverTab("working")
  const lane = (name: string) => document.querySelector(`[data-collection="${name}"] [data-session-id="${root.id}"]`)
  await waitFor(() => statusOf(root.id) === labels.awaitingApproval, "child approval reaches the root")
  expect(lane("working")).not.toBeNull()
  expect(document.querySelector(".workbench-island-list small")?.textContent).toBe(labels.awaitingApproval)
  stream.push(
    {
      id: "child_reply", type: "permission.replied",
      properties: { sessionID: child.id, requestID: "per_child", reply: "once" },
    } as SdkEvent,
    sibling,
  )
  await waitFor(() => document.querySelector(".workbench-island-list small")?.textContent === labels.running)
  expect(lane("working")).not.toBeNull()
  stream.push({ id: "child_idle", type: "session.idle", properties: { sessionID: child.id } } as SdkEvent, sibling)
  hoverTab("idle")
  await waitFor(() => !!lane("idle"), "child finished")
})

test("a snapshot in flight cannot overwrite sessions or statuses that arrived while it was pending", async () => {
  const secondList = Promise.withResolvers<{ data: Session[] }>()
  const secondStatus = Promise.withResolvers<{ data: Record<string, SessionStatus> }>()
  const stream = createStream()
  let listCalls = 0
  let statusCalls = 0
  const client = {
    session: {
      list: () => {
        listCalls++
        return listCalls === 1 ? Promise.resolve({ data: [session("ses_1", "One")] }) : secondList.promise
      },
      status: () => {
        statusCalls++
        return statusCalls === 1 ? Promise.resolve({ data: {} }) : secondStatus.promise
      },
      update: async () => ({ data: {} }),
    },
    permission: { list: async () => ({ data: [] }) },
    question: { list: async () => ({ data: [] }) },
    global: {
      event: async (options?: { signal?: AbortSignal }) => {
        options?.signal?.addEventListener("abort", () => stream.close(), { once: true })
        return stream.response
      },
    },
  } as unknown as OpencodeClient
  mount(client)
  hoverTab("idle")
  await waitFor(() => !!document.querySelector('[data-session-id="ses_1"]'), "initial row")

  // The first SSE connection must fetch again: its subscription did not protect the initial snapshot.
  stream.push({ id: "connected-1", type: "server.connected", properties: {} } as unknown as SdkEvent)
  await waitFor(() => listCalls === 2 && statusCalls === 2, "refresh in flight")

  // 快照尚未返回时，新会话与新状态先到。
  stream.push({
    id: "evt_created", type: "session.created",
    properties: { sessionID: "ses_2", info: session("ses_2", "Two", { time: { created: 1, updated: 9 } }) },
  } as SdkEvent)
  stream.push({
    id: "evt_status", type: "session.status", properties: { sessionID: "ses_1", status: { type: "busy" } },
  } as SdkEvent)
  await Bun.sleep(50)

  // 旧快照不含新会话，也不含 busy 状态；落地后必须被在途事件修正。
  secondList.resolve({ data: [session("ses_1", "One")] })
  secondStatus.resolve({ data: {} })

  await waitFor(() => !!document.querySelector('[data-session-id="ses_2"]'), "buffered session survives snapshot")
  hoverTab("working")
  await waitFor(
    () => !!document.querySelector('[data-collection="working"] [data-session-id="ses_1"]'),
    "buffered status survives snapshot",
  )
})

test("an in-flight snapshot from the previous project cannot land after the switch", async () => {
  const pending = Promise.withResolvers<{ data: Session[] }>()
  let calls = 0
  const client = {
    session: {
      list: () => {
        calls++
        return calls === 1
          ? pending.promise
          : Promise.resolve({ data: [session("ses_new", "New", { projectID: "proj_2" })] })
      },
      status: async () => ({ data: {} }),
      update: async () => ({ data: {} }),
    },
    permission: { list: async () => ({ data: [] }) },
    question: { list: async () => ({ data: [] }) },
    global: { event: async () => emptyStream() },
  } as unknown as OpencodeClient

  const [project, setProject] = createSignal("proj_1")
  cleanups.push(
    render(
      () => <WorkbenchSessionIsland preload client={client} directory={directory} projectID={project()} />,
      document.body,
    ),
  )
  await waitFor(() => calls === 1, "first snapshot")
  setProject("proj_2")
  hoverTab("idle")
  await waitFor(() => !!document.querySelector('[data-session-id="ses_new"]'), "second snapshot")
  pending.resolve({ data: [session("ses_old", "Old", { projectID: "proj_1" })] })
  await Bun.sleep(30)

  expect(document.querySelector('[data-session-id="ses_old"]')).toBeNull()
  expect(document.querySelector('[data-session-id="ses_new"]')).not.toBeNull()
})

test("a failed action keeps the session and surfaces the action error", async () => {
  const { client } = createIslandClient({ sessions: [session("ses_live", "Live")] })
  ;(client.session.update as unknown as () => Promise<unknown>) = async () => {
    throw new Error("boom")
  }
  mount(client)
  hoverTab("idle")
  await waitFor(() => !!document.querySelector('[data-session-id="ses_live"]'))

  document.querySelector<HTMLButtonElement>('[data-session-id="ses_live"] [data-action="island-archive"]')!.click()
  await waitFor(() => !!document.querySelector('.workbench-island-popover [role="alert"]'))
  expect(document.querySelector('[data-session-id="ses_live"]')).not.toBeNull()
})

test("a running root outside the 20-row recent page still appears without reading older pages", async () => {
  const recent = Array.from({ length: 20 }, (_, index) => session(`ses_recent_${index}`, `Recent ${index}`))
  const old = session("ses_running_old", "Older running task")
  const { client, calls } = createIslandClient({ sessions: recent, statuses: { [old.id]: { type: "busy" } } })
  const reads: string[] = []
  Object.assign(client.session, {
    get: async (query: { sessionID: string }) => {
      reads.push(query.sessionID)
      return { data: old }
    },
  })
  mount(client)
  hoverTab("working")
  await waitFor(() => !!document.querySelector('[data-session-id="ses_running_old"]'))
  expect(reads).toEqual([old.id])
  expect(calls.list).toHaveLength(1)
  expect(calls.list[0]).toMatchObject({ limit: 20, scope: "project", archivedOnly: false })
  expect(islandTab("idle").querySelector("b")?.textContent).toBe("20")
})

test("the first page is usable while another worktree is still loading its status", async () => {
  const sibling = directory + "/slow-tree"
  const pending = Promise.withResolvers<{ data: Record<string, SessionStatus> }>()
  const row = session("ses_ready", "Ready to open")
  const { client } = createIslandClient({ sessions: [row] })
  Object.assign(client.session, {
    status: (input: { directory: string }) =>
      input.directory === sibling ? pending.promise : Promise.resolve({ data: {} }),
  })
  cleanups.push(
    render(
      () => (
        <WorkbenchSessionIsland
          preload
          client={client}
          directory={directory}
          directories={[sibling]}
          projectID={projectID}
        />
      ),
      document.body,
    ),
  )
  hoverTab("working")
  await waitFor(() => !!document.querySelector('[data-collection="pending"] [data-session-id="ses_ready"]'))
  expect(document.querySelector('[data-session-id="ses_ready"] a')?.getAttribute("href")).toBe("#code/proj_1/ses_ready")
  expect(islandTab("idle").querySelector("b")?.textContent).toBe("…")
  pending.resolve({ data: {} })
  await waitFor(() => islandTab("idle").querySelector("b")?.textContent === "1")
  expect(document.querySelector('[data-collection="pending"]')).toBeNull()
})

test("live status and permission replies survive an auxiliary snapshot that arrives after the list", async () => {
  const pending = Promise.withResolvers<{ data: Record<string, SessionStatus> }>()
  const row = session("ses_live", "Live updates")
  const { client, stream } = createIslandClient({ sessions: [row], permissions: [permission("stale", row.id)] })
  Object.assign(client.session, { status: () => pending.promise })
  mount(client)
  hoverTab("working")
  await waitFor(() => !!document.querySelector('[data-collection="pending"] [data-session-id="ses_live"]'))
  stream.push({
    id: "busy", type: "session.status", properties: { sessionID: row.id, status: { type: "busy" } },
  } as SdkEvent)
  await waitFor(() => !!document.querySelector('[data-collection="working"] [data-session-id="ses_live"]'))
  stream.push({ id: "idle", type: "session.idle", properties: { sessionID: row.id } } as SdkEvent)
  stream.push({
    id: "replied", type: "permission.replied",
    properties: { sessionID: row.id, requestID: "stale", reply: "once" },
  } as SdkEvent)
  await waitFor(() => !!document.querySelector('[data-collection="pending"] [data-session-id="ses_live"]'))
  pending.resolve({ data: { [row.id]: { type: "busy" } } })
  await waitFor(() => islandTab("idle").querySelector("b")?.textContent === "1")
  expect(islandTab("working").querySelector("b")?.textContent).toBe("0")
})

test("an auxiliary failure keeps links usable and can be retried without misclassifying rows", async () => {
  const row = session("ses_retry_status", "Keep this link")
  const { client } = createIslandClient({
    sessions: [row, session("ses_busy", "Running"), session("ses_wait", "Review")],
    statuses: { ses_busy: { type: "busy" } },
    permissions: [permission("per_1", "ses_wait")],
  })
  let attempts = 0
  Object.assign(client.question, {
    list: async () => {
      if (++attempts === 1) throw new Error("questions unavailable")
      return { data: [] }
    },
  })
  mount(client)
  hoverTab("working")
  await waitFor(() => !!document.querySelector('[data-collection="pending"] [data-session-id="ses_retry_status"]'))
  expect(islandTab("idle").querySelector("b")?.textContent).toBe("…")
  expect(statusOf("ses_busy")).toBe(labels.running)
  expect(statusOf("ses_wait")).toBe(labels.awaitingApproval)
  const retry = document.querySelector<HTMLButtonElement>('[data-action="island-retry-pending"]')
  expect(retry).not.toBeNull()
  retry!.click()
  await waitFor(() => islandTab("idle").querySelector("b")?.textContent === "1")
  expect(attempts).toBe(2)
})

test("a reconnect keeps known rows stable but newly discovered rows await fresh status", async () => {
  const pending = Promise.withResolvers<{ data: Record<string, SessionStatus> }>()
  const old = session("ses_known", "Known idle")
  const fresh = session("ses_discovered", "New running task")
  const { client, stream } = createIslandClient()
  let listCalls = 0
  let statusCalls = 0
  Object.assign(client.session, {
    list: async () => ({ data: ++listCalls === 1 ? [old] : [old, fresh] }),
    status: () => (++statusCalls === 1 ? Promise.resolve({ data: {} }) : pending.promise),
  })
  mount(client)
  hoverTab("idle")
  await waitFor(() => islandTab("idle").querySelector("b")?.textContent === "1")
  stream.push({ id: "connected", type: "server.connected", properties: {} } as SdkEvent)
  await waitFor(() => !!document.querySelector('[data-collection="pending"] [data-session-id="ses_discovered"]'))
  expect(document.querySelector('[data-collection="idle"] [data-session-id="ses_known"]')).not.toBeNull()
  expect(document.querySelector('[data-collection="idle"] [data-session-id="ses_discovered"]')).toBeNull()
  pending.resolve({ data: { [fresh.id]: { type: "busy" } } })
  await waitFor(() => islandTab("working").querySelector("b")?.textContent === "1")
  hoverTab("working")
  expect(document.querySelector('[data-collection="working"] [data-session-id="ses_discovered"]')).not.toBeNull()
})

const sibling = "D:/linked"
function multiTree(client: OpencodeClient, onUnauthorized?: () => void) {
  cleanups.push(render(() => <WorkbenchSessionIsland
    preload client={client} projectID={projectID} directory={directory}
    directories={[directory, sibling, "D:\\linked\\"]} onUnauthorized={onUnauthorized}
  />, document.body))
}

test("worktree activity uses one snapshot, checks child ownership and replays a newer answer", async () => {
  const root = session("root", "Root")
  const retry = session("retry", "Retry")
  const { client, calls, stream } = createIslandClient({ sessions: [root, retry] })
  const gate = Promise.withResolvers<void>()
  const details: string[] = []
  let reads = 0
  Object.assign(client.global, { sessionActivity: async () => {
    reads++
    await gate.promise
    return { response: new Response(), data: {
      statuses: [
        { directory, sessionID: retry.id, type: "retry" },
        { directory: "D:/foreign", sessionID: "outside", type: "busy" },
        { directory: sibling, sessionID: "otherProject", type: "busy" },
      ],
      permissions: [{ directory: "D:\\linked", sessionID: "child", id: "permit" }],
      questions: [{ directory: sibling, sessionID: "child", id: "ask" }],
    } }
  } })
  Object.assign(client.session, { get: async (input: { directory: string; sessionID: string }) => {
    details.push(input.directory.replaceAll("\\", "/").replace(/\/$/, "") + "/" + input.sessionID)
    return { data: session(input.sessionID, "Child", {
      directory: sibling, parentID: root.id, projectID: input.sessionID === "child" ? projectID : "elsewhere",
    }) }
  } })
  multiTree(client)
  hoverTab("working")
  await waitFor(() => calls.list.length === 1)
  expect(reads).toBe(1)
  await waitFor(() => !!document.querySelector('[data-collection="pending"] [data-session-id="root"]'))
  stream.push({ type: "permission.replied", id: "answer", properties: {
    requestID: "permit", sessionID: "child", reply: "once",
  } } as SdkEvent, sibling)
  await Bun.sleep(5)
  gate.resolve()
  await waitFor(() => statusOf("root") === labels.awaitingAnswer)
  expect(statusOf("retry")).toBe(labels.retrying)
  expect(details.sort()).toEqual([sibling + "/child", sibling + "/otherProject"])
  expect(calls.status.length + calls.permission.length + calls.question.length).toBe(0)
  stream.push({ type: "question.rejected", id: "rejected", properties: { requestID: "ask", sessionID: "child" } } as SdkEvent, sibling)
  await waitFor(() => islandTab("idle").querySelector("b")?.textContent === "1")
})

for (const code of [404, 200]) {
  test(`worktree activity falls back only for an old server (${code}) and deduplicates paths`, async () => {
    const { client, calls } = createIslandClient({ sessions: [session("live", "Task")], statuses: { live: { type: "busy" } } })
    Object.assign(client.global, { sessionActivity: async () => ({
      response: new Response("", { status: code, headers: { "content-type": "text/html" } }),
    }) })
    multiTree(client)
    await waitFor(() => islandTab("working").querySelector("b")?.textContent === "1")
    for (const reads of [calls.status, calls.permission, calls.question]) expect(reads.length).toBe(2)
  })
}

for (const code of [401, 403, 503, 200]) {
  test(`worktree activity does not fan out or declare idle on a failed or incomplete snapshot (${code})`, async () => {
    const { client, calls } = createIslandClient({ sessions: [session("active", "Task")] })
    let unauth = 0
    let reads = 0
    Object.assign(client.global, { sessionActivity: async () => {
      reads++
      return { response: new Response("", { status: code }), data: { permissions: [] } }
    } })
    multiTree(client, () => unauth++)
    hoverTab("working")
    expect(calls.status.length + calls.permission.length + calls.question.length).toBe(0)
    await waitFor(() => !!unauth || !!document.querySelector('[data-action="island-retry-pending"]'))
    expect(reads).toBe(1)
    expect(unauth).toBe(code === 401 ? 1 : 0)
    expect(calls.status.length + calls.permission.length + calls.question.length).toBe(0)
    if (!unauth) expect(islandTab("idle").querySelector("b")?.textContent).toBe("…")
  })
}

test("worktree activity keeps the current page when the home target republishes an identical scope", async () => {
  const { client, calls } = createIslandClient({ sessions: [session("live", "Task")] })
  const [scope, set] = createSignal({ client, directory, projectID })
  cleanups.push(render(() => <WorkbenchSessionIsland client={scope().client} directory={scope().directory} projectID={scope().projectID} preload />, document.body))
  await waitFor(() => islandTab("idle").querySelector("b")?.textContent === "1")
  set({ client, directory, projectID })
  await Bun.sleep(5)
  expect(calls.list).toHaveLength(1)
  expect(calls.status).toHaveLength(1)
})

test("first home project attaches to a pinned panel, changing the project closes it", async () => {
  const { client } = createIslandClient()
  const [project, setProject] = createSignal<string>()
  cleanups.push(
    render(
      () => <WorkbenchSessionIsland mode="code" client={client} directory={directory} projectID={project()} />,
      document.body,
    ),
  )
  const toggle = document.querySelector<HTMLButtonElement>('[data-action="island-toggle"]')!
  toggle.click()
  expect(toggle.getAttribute("aria-expanded")).toBe("true")
  setProject(projectID)
  await waitFor(() => islandTab("idle").querySelector("b")?.textContent === "0")
  expect(toggle.getAttribute("aria-expanded")).toBe("true")
  setProject("proj_2")
  expect(toggle.getAttribute("aria-expanded")).toBe("false")
})
