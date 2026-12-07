import { afterEach, expect, test } from "bun:test"
import type {
  Event as SdkEvent,
  OpencodeClient,
  PermissionRequest,
  QuestionRequest,
  Session,
  SessionStatus,
} from "@redcode-ai/sdk/v2/client"
import { render } from "solid-js/web"
import type { WorkspaceEventSource } from "./session-event-source"
import { boardLanes, WorkbenchHomeBoard } from "./workbench-home-board"
import { workbenchHomeBoardT as copy } from "./workbench-home-board.strings"
import { workbenchLabels } from "./workbench-home-data"
import { guiV2Locale } from "./strings"
import type { WorkspaceEntry } from "./workspace-sessions"

const directory = "D:/workbench-board"
const projectID = "proj_1"
const project: WorkspaceEntry = { id: projectID, title: "Workbench board", directory, detail: "" }
const labels = workbenchLabels(guiV2Locale)
const cleanups: Array<() => void> = []

afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose()
  document.body.replaceChildren()
  localStorage.clear()
})

function session(id: string, title: string, overrides: Partial<Session> = {}): Session {
  return {
    id,
    projectID,
    directory,
    title,
    mode: "code",
    time: { created: 1, updated: 2 },
    ...overrides,
  } as Session
}

function permission(id: string, sessionID: string): PermissionRequest {
  return { id, sessionID, permission: "bash", patterns: [], metadata: {}, always: [] }
}

function createBoardClient(
  input: {
    sessions?: Session[]
    archived?: Session[]
    statuses?: Record<string, SessionStatus>
    permissions?: PermissionRequest[]
    questions?: QuestionRequest[]
  } = {},
) {
  const calls = {
    list: [] as unknown[],
    experimentalList: [] as unknown[],
    status: [] as unknown[],
    permission: [] as unknown[],
    question: [] as unknown[],
    update: [] as unknown[],
  }
  const all = () => [...(input.sessions ?? []), ...(input.archived ?? [])]
  const client = {
    session: {
      list: async (params: unknown) => {
        calls.list.push(params)
        return { data: input.sessions ?? [] }
      },
      status: async (params: unknown) => {
        calls.status.push(params)
        return { data: input.statuses ?? {} }
      },
      update: async (params: {
        sessionID: string
        directory?: string
        time?: { archived?: number }
        unarchive?: boolean
      }) => {
        calls.update.push(params)
        const source = all().find((item) => item.id === params.sessionID)
        if (!source) return { data: { id: params.sessionID } }
        const time = {
          ...source.time,
          archived: params.unarchive ? undefined : (params.time?.archived ?? source.time.archived),
        }
        return { data: { ...source, directory: params.directory, time } }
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
  } as unknown as OpencodeClient
  return { client, calls }
}

function createEvents() {
  const calls = { listeners: 0 }
  let handler: ((event: SdkEvent, directory?: string) => void) | undefined
  const source = {
    listen: () => () => {},
    listenGlobal: (event: (value: SdkEvent, scope?: string) => void, _connected: () => void) => {
      calls.listeners++
      handler = event
      return () => {
        handler = undefined
      }
    },
  } as unknown as WorkspaceEventSource
  return {
    source,
    calls,
    push(event: SdkEvent) {
      handler?.(event)
    },
  }
}

async function waitFor(check: () => boolean, label = "board state") {
  const limit = Date.now() + 3000
  while (!check()) {
    if (Date.now() >= limit) throw Error(`Expected ${label} did not arrive`)
    await Bun.sleep(5)
  }
}

const mount = (client: OpencodeClient, source?: WorkspaceEventSource) =>
  cleanups.push(
    render(() => <WorkbenchHomeBoard client={client} project={project} eventSource={source} />, document.body),
  )

const laneCards = (lane: string) =>
  document.querySelectorAll<HTMLElement>(`[data-lane="${lane}"] .workbench-home-board-card`)

test("boardLanes separates working, attention and idle and caps the idle lane", () => {
  const idle = Array.from({ length: 12 }, (_, index) => session(`ses_${index}`, `Idle ${index}`))
  const busy = session("ses_busy", "Busy")
  const retrying = session("ses_retry", "Retrying")
  const waiting = session("ses_wait", "Waiting")
  const alsoWaiting = session("ses_both", "Busy but asking")
  const view = boardLanes(
    [...idle, busy, retrying, waiting, alsoWaiting],
    {
      ses_busy: { type: "busy" },
      ses_retry: { type: "retry", attempt: 1, message: "retry", next: 0 },
      ses_both: { type: "busy" },
    },
    { permissions: new Set(["ses_wait"]), questions: new Set(["ses_both"]) },
  )
  expect(view.lanes.map((lane) => [lane.id, lane.total])).toEqual([
    ["working", 2],
    ["attention", 2],
    ["idle", 12],
  ])
  expect(view.lanes[0]!.rows.map((row) => row.id)).toEqual(["ses_busy", "ses_retry"])
  expect(view.lanes[1]!.rows.map((row) => row.id)).toEqual(["ses_wait", "ses_both"])
  expect(view.lanes[2]!.rows).toHaveLength(9)
  expect(view.hidden).toBe(3)
})

test("the board groups live sessions, links into the workspace and expands the idle lane", async () => {
  const idle = Array.from({ length: 12 }, (_, index) =>
    session(`ses_${index}`, index === 0 ? "[Minmin] Fix cache" : `Idle ${index}`, {
      time: { created: 1, updated: 100 - index },
    }),
  )
  const { client } = createBoardClient({ sessions: idle })
  mount(client)
  await waitFor(() => laneCards("idle").length === 9, "nine idle cards")

  const title = document.querySelector('[data-session-id="ses_0"] [data-slot="board-card-title"]')
  expect(title?.textContent).toBe("Fix cache")
  expect(document.querySelector('[data-session-id="ses_0"] [data-slot="board-card-soul"]')?.textContent).toBe("Minmin")
  expect(document.querySelector<HTMLAnchorElement>('[data-session-id="ses_5"] a')?.getAttribute("href")).toBe(
    "#code/proj_1/ses_5",
  )
  expect(document.querySelector('[data-slot="board-hidden"]')?.textContent).toBe(copy("hidden", { count: 3 }))
  expect(document.querySelectorAll('[data-lane="working"] .workbench-home-board-card')).toHaveLength(0)

  document.querySelector<HTMLButtonElement>('[data-action="board-idle-expand"]')!.click()
  await waitFor(() => laneCards("idle").length === 12, "all idle cards")
  expect(document.querySelector('[data-slot="board-hidden"]')).toBeNull()

  document.querySelector<HTMLButtonElement>('[data-action="board-idle-collapse"]')!.click()
  await waitFor(() => laneCards("idle").length === 9, "collapsed idle cards")
})

test("one shared event stream moves a session between lanes", async () => {
  const one = session("ses_1", "Live work")
  const { client, calls } = createBoardClient({ sessions: [one] })
  const events = createEvents()
  mount(client, events.source)
  await waitFor(() => laneCards("idle").length === 1, "initial idle card")
  expect(events.calls.listeners).toBe(1)

  events.push({
    id: "status",
    type: "session.status",
    properties: { sessionID: "ses_1", status: { type: "busy" } },
  } as SdkEvent)
  await waitFor(() => laneCards("working").length === 1, "session starts working")
  expect(document.querySelector('[data-session-id="ses_1"] [data-slot="board-card-status"]')?.textContent).toContain(
    labels.running,
  )

  events.push({ id: "ask", type: "permission.asked", properties: permission("per_1", "ses_1") } as SdkEvent)
  await waitFor(() => laneCards("attention").length === 1, "permission request needs attention")
  expect(document.querySelector('[data-session-id="ses_1"] [data-slot="board-card-status"]')?.textContent).toContain(
    labels.awaitingApproval,
  )

  events.push({
    id: "reply",
    type: "permission.replied",
    properties: { sessionID: "ses_1", requestID: "per_1", reply: "once" },
  } as SdkEvent)
  await waitFor(() => laneCards("working").length === 1, "back to working")

  events.push({ id: "done", type: "session.idle", properties: { sessionID: "ses_1" } } as SdkEvent)
  await waitFor(() => laneCards("idle").length === 1, "back to idle")
  expect(calls.list).toHaveLength(1)
  expect(events.calls.listeners).toBe(1)
})

test("a status that arrives while the snapshot is in flight is not overwritten", async () => {
  const list = Promise.withResolvers<{ data: Session[] }>()
  const statuses = Promise.withResolvers<{ data: Record<string, SessionStatus> }>()
  let listCalls = 0
  let statusCalls = 0
  const client = {
    session: {
      list: () => (++listCalls === 1 ? list.promise : Promise.resolve({ data: [session("ses_1", "One")] })),
      status: () => (++statusCalls === 1 ? statuses.promise : Promise.resolve({ data: {} })),
      update: async () => ({ data: {} }),
    },
    permission: { list: async () => ({ data: [] }) },
    question: { list: async () => ({ data: [] }) },
  } as unknown as OpencodeClient
  const events = createEvents()
  mount(client, events.source)
  await waitFor(() => listCalls === 1, "session snapshot in flight")
  list.resolve({ data: [session("ses_1", "One")] })
  await waitFor(() => statusCalls === 1, "status snapshot in flight")
  events.push({
    id: "busy",
    type: "session.status",
    properties: { sessionID: "ses_1", status: { type: "busy" } },
  } as SdkEvent)
  statuses.resolve({ data: {} })
  await waitFor(() => laneCards("working").length === 1, "live status survives the snapshot")
})

test("archiving and restoring go through session.update and the archive list", async () => {
  const live = session("ses_live", "Live")
  const old = session("ses_old", "Old", { time: { created: 1, updated: 3, archived: 10 } })
  const { client, calls } = createBoardClient({ sessions: [live], archived: [old] })
  mount(client)
  await waitFor(() => !!document.querySelector('[data-session-id="ses_live"]'), "live card")

  document.querySelector<HTMLButtonElement>('[data-action="board-archive"]')!.click()
  await waitFor(() => !document.querySelector('[data-session-id="ses_live"]'), "archived card removed")
  const archivedCall = calls.update[0] as { sessionID: string; directory: string; time?: { archived?: number } }
  expect(archivedCall.sessionID).toBe("ses_live")
  expect(archivedCall.directory).toBe(directory)
  expect(typeof archivedCall.time?.archived).toBe("number")

  document.querySelector<HTMLButtonElement>('[data-action="board-archived-toggle"]')!.click()
  await waitFor(
    () => !!document.querySelector('[data-slot="board-archived"] [data-session-id="ses_old"]'),
    "archive row",
  )
  expect(calls.experimentalList[0]).toMatchObject({
    directory,
    roots: true,
    archivedOnly: true,
    mode: "code",
  })

  document.querySelector<HTMLButtonElement>('[data-action="board-restore"]')!.click()
  await waitFor(() => !document.querySelector('[data-slot="board-archived"] [data-session-id="ses_old"]'), "restored")
  expect(calls.update[1]).toMatchObject({ sessionID: "ses_old", directory, unarchive: true })
  await waitFor(() => !!document.querySelector('[data-lane="idle"] [data-session-id="ses_old"]'), "restored card")
})

test("a failed snapshot shows an error and retry reloads the board", async () => {
  const client = {
    session: {
      list: async () => {
        throw new Error("boom")
      },
      status: async () => ({ data: {} }),
    },
    permission: { list: async () => ({ data: [] }) },
    question: { list: async () => ({ data: [] }) },
  } as unknown as OpencodeClient
  mount(client)
  await waitFor(() => !!document.querySelector('[data-action="board-retry"]'), "load error")
  expect(document.querySelector('[role="alert"]')?.textContent).toContain(copy("loadError"))

  Object.assign(client.session, {
    list: async () => ({ data: [session("ses_1", "Recovered")] }),
  })
  document.querySelector<HTMLButtonElement>('[data-action="board-retry"]')!.click()
  await waitFor(() => laneCards("idle").length === 1, "board recovers")
})
