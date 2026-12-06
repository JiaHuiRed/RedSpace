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
import { WorkbenchBoard } from "./workbench-home-board"

const directory = "D:/workbench-board"
const projectID = "proj_1"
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
    time: { created: 1, updated: 2 },
    ...overrides,
  } as Session
}

function permission(id: string, sessionID: string): PermissionRequest {
  return { id, sessionID, permission: "bash", patterns: [], metadata: {}, always: [] }
}

function question(id: string, sessionID: string): QuestionRequest {
  return {
    id,
    sessionID,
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

function createBoardClient(input: {
  sessions?: Session[]
  archived?: Session[]
  statuses?: Record<string, SessionStatus>
  permissions?: PermissionRequest[]
  questions?: QuestionRequest[]
} = {}) {
  const calls = {
    list: [] as unknown[],
    experimentalList: [] as unknown[],
    status: [] as unknown[],
    permission: [] as unknown[],
    question: [] as unknown[],
    update: [] as unknown[],
    events: 0,
  }
  const stream = createStream()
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
  cleanups.push(render(() => <WorkbenchBoard client={client} directory={directory} projectID={project} />, document.body))

test("loads SDK rows into the V1 three lanes and links sessions into the project route", async () => {
  const idle = session("ses_idle", "Idle session")
  const busy = session("ses_busy", "Working session", { time: { created: 1, updated: 3 } })
  const waiting = session("ses_wait", "Waiting session", { time: { created: 1, updated: 4 } })
  const { client } = createBoardClient({
    sessions: [idle, busy, waiting],
    statuses: { ses_busy: { type: "busy" } },
    permissions: [permission("per_1", "ses_wait")],
  })
  mount(client)

  await waitFor(() => !!document.querySelector('[data-session-id="ses_idle"]'))
  expect(document.querySelector('[data-lane="working"] [data-session-id="ses_busy"]')).not.toBeNull()
  expect(document.querySelector('[data-lane="attention"] [data-session-id="ses_wait"]')).not.toBeNull()
  expect(document.querySelector('[data-lane="idle"] [data-session-id="ses_idle"]')).not.toBeNull()
  expect(document.querySelector<HTMLAnchorElement>('[data-session-id="ses_idle"] a')?.getAttribute("href")).toBe(
    "#code/proj_1/ses_idle",
  )
})

test("search filters only the rows already loaded", async () => {
  const { client, calls } = createBoardClient({
    sessions: [session("ses_alpha", "Alpha task"), session("ses_beta", "Beta task")],
  })
  mount(client)
  await waitFor(() => !!document.querySelector('[data-session-id="ses_beta"]'))

  const input = document.querySelector<HTMLInputElement>('[data-slot="home-board-search"]')!
  input.value = "alpha"
  input.dispatchEvent(new Event("input", { bubbles: true }))

  await waitFor(() => !document.querySelector('[data-session-id="ses_beta"]'))
  expect(document.querySelector('[data-session-id="ses_alpha"]')).not.toBeNull()
  expect(calls.list).toHaveLength(1)
})

test("the activity island follows live work even when the board search hides it", async () => {
  const { client, calls, stream } = createBoardClient({
    sessions: [session("ses_active", "Review"), session("ses_wait", "Waiting"), session("ses_idle", "Notes")],
    statuses: { ses_active: { type: "busy" } },
    questions: [question("q_1", "ses_wait")],
  })
  mount(client)
  const trigger = () => document.querySelector<HTMLButtonElement>('[data-action="home-activity"]')
  await waitFor(() => !!trigger())
  const search = document.querySelector<HTMLInputElement>('[data-slot="home-board-search"]')!
  search.value = "Notes"
  search.dispatchEvent(new Event("input", { bubbles: true }))
  trigger()!.click()
  const links = () => Array.from(document.querySelectorAll<HTMLAnchorElement>(".workbench-island-list a"))
  expect(links().map((link) => link.hash)).toEqual(["#code/proj_1/ses_wait", "#code/proj_1/ses_active"])
  stream.push({
    id: "reply",
    type: "question.replied",
    properties: { sessionID: "ses_wait", requestID: "q_1", answers: [] },
  } as SdkEvent)
  await waitFor(() => links().length === 1)
  stream.push({ id: "done", type: "session.idle", properties: { sessionID: "ses_active" } } as SdkEvent)
  await waitFor(() => !!document.querySelector(".workbench-island-idle"))
  expect(links()).toHaveLength(0)
  expect(calls.list).toHaveLength(1)
})

test("archiving removes the card through session.update with the session directory", async () => {
  const { client, calls } = createBoardClient({ sessions: [session("ses_live", "Live")] })
  mount(client)
  await waitFor(() => !!document.querySelector('[data-session-id="ses_live"]'))

  document.querySelector<HTMLButtonElement>('[data-action="home-archive"][data-session-id="ses_live"]')!.click()
  await waitFor(() => !document.querySelector('[data-session-id="ses_live"]'))

  const update = calls.update[0] as { sessionID: string; directory: string; time?: { archived?: number } }
  expect(update.sessionID).toBe("ses_live")
  expect(update.directory).toBe(directory)
  expect(typeof update.time?.archived).toBe("number")
})

test("archived view loads archivedOnly and unarchives through session.update", async () => {
  const old = session("ses_old", "Archived", { time: { created: 1, updated: 2, archived: 10 } })
  const { client, calls } = createBoardClient({ sessions: [session("ses_live", "Live")], archived: [old] })
  mount(client)
  await waitFor(() => !!document.querySelector('[data-session-id="ses_live"]'))

  document.querySelector<HTMLButtonElement>('[data-action="home-board-toggle-archived"]')!.click()
  await waitFor(() => !!document.querySelector('[data-session-id="ses_old"]'))
  expect(calls.experimentalList[0]).toMatchObject({ archivedOnly: true, mode: "code", directory })

  document.querySelector<HTMLButtonElement>('[data-action="home-unarchive"][data-session-id="ses_old"]')!.click()
  await waitFor(() => !document.querySelector('[data-session-id="ses_old"]'))
  expect(calls.update[0]).toMatchObject({ sessionID: "ses_old", directory, unarchive: true })
})

test("one SSE stream drives lane moves without re-reading the table", async () => {
  const { client, calls, stream } = createBoardClient({ sessions: [session("ses_1", "One")] })
  mount(client)
  await waitFor(() => !!document.querySelector('[data-session-id="ses_1"]'))
  expect(calls.events).toBe(1)
  const lists = calls.list.length

  stream.push({
    id: "evt_status",
    type: "session.status",
    properties: { sessionID: "ses_1", status: { type: "busy" } },
  } as SdkEvent)
  await waitFor(() => !!document.querySelector('[data-lane="working"] [data-session-id="ses_1"]'), "working lane")

  // token 级事件不得触发整表重读。
  stream.push({
    id: "evt_message",
    type: "message.part.updated",
    properties: { sessionID: "ses_1", part: {}, time: Date.now() },
  } as unknown as SdkEvent)
  await Bun.sleep(20)
  expect(calls.list).toHaveLength(lists)

  stream.push({ id: "evt_permission", type: "permission.asked", properties: permission("per_1", "ses_1") } as SdkEvent)
  await waitFor(() => !!document.querySelector('[data-lane="attention"] [data-session-id="ses_1"]'), "attention lane")

  stream.push({
    id: "evt_replied",
    type: "permission.replied",
    properties: { sessionID: "ses_1", requestID: "per_1", reply: "once" },
  } as SdkEvent)
  await waitFor(() => !!document.querySelector('[data-lane="working"] [data-session-id="ses_1"]'), "back to working")
})

test("question.asked and question.replied move the same way", async () => {
  const { client, stream } = createBoardClient({ sessions: [session("ses_1", "One")] })
  mount(client)
  await waitFor(() => !!document.querySelector('[data-session-id="ses_1"]'))

  stream.push({ id: "evt_question", type: "question.asked", properties: question("q_1", "ses_1") } as SdkEvent)
  await waitFor(() => !!document.querySelector('[data-lane="attention"] [data-session-id="ses_1"]'), "question lane")

  stream.push({
    id: "evt_question_replied",
    type: "question.replied",
    properties: { sessionID: "ses_1", requestID: "q_1", answers: [["Yes"]] },
  } as SdkEvent)
  await waitFor(() => !!document.querySelector('[data-lane="idle"] [data-session-id="ses_1"]'), "back to idle")
})

test("answering one of two permissions for the same session keeps it in attention", async () => {
  const { client, stream } = createBoardClient({
    sessions: [session("ses_1", "One")],
    permissions: [permission("per_1", "ses_1"), permission("per_2", "ses_1")],
  })
  mount(client)
  await waitFor(
    () => !!document.querySelector('[data-lane="attention"] [data-session-id="ses_1"]'),
    "initial attention",
  )

  stream.push({
    id: "evt_reply_one",
    type: "permission.replied",
    properties: { sessionID: "ses_1", requestID: "per_1", reply: "once" },
  } as SdkEvent)
  await Bun.sleep(40)
  expect(document.querySelector('[data-lane="attention"] [data-session-id="ses_1"]')).not.toBeNull()

  stream.push({
    id: "evt_reply_two",
    type: "permission.replied",
    properties: { sessionID: "ses_1", requestID: "per_2", reply: "once" },
  } as SdkEvent)
  await waitFor(() => !!document.querySelector('[data-lane="idle"] [data-session-id="ses_1"]'), "leaves attention")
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
      () => <WorkbenchBoard client={client} projectID={projectID} directory={directory} directories={[sibling]} />,
      document.body,
    ),
  )
  const lane = (name: string) => document.querySelector(`[data-lane="${name}"] [data-session-id="${root.id}"]`)
  await waitFor(() => !!lane("attention"), "child approval reaches the root")
  stream.push(
    {
      id: "child_reply",
      type: "permission.replied",
      properties: { sessionID: child.id, requestID: "per_child", reply: "once" },
    } as SdkEvent,
    sibling,
  )
  await waitFor(() => !!lane("working"), "reply leaves the child running")
  stream.push({ id: "child_idle", type: "session.idle", properties: { sessionID: child.id } } as SdkEvent, sibling)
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
  await waitFor(() => !!document.querySelector('[data-session-id="ses_1"]'), "initial row")

  // The first SSE connection must fetch again: its subscription did not protect the initial snapshot.
  stream.push({ id: "connected-1", type: "server.connected", properties: {} } as unknown as SdkEvent)
  await waitFor(() => listCalls === 2 && statusCalls === 2, "refresh in flight")

  // 快照尚未返回时，新会话与新状态先到。
  stream.push({
    id: "evt_created",
    type: "session.created",
    properties: { sessionID: "ses_2", info: session("ses_2", "Two", { time: { created: 1, updated: 9 } }) },
  } as SdkEvent)
  stream.push({
    id: "evt_status",
    type: "session.status",
    properties: { sessionID: "ses_1", status: { type: "busy" } },
  } as SdkEvent)
  await Bun.sleep(50)

  // 旧快照不含新会话，也不含 busy 状态；落地后必须被在途事件修正。
  secondList.resolve({ data: [session("ses_1", "One")] })
  secondStatus.resolve({ data: {} })

  await waitFor(() => !!document.querySelector('[data-session-id="ses_2"]'), "buffered session survives snapshot")
  await waitFor(
    () => !!document.querySelector('[data-lane="working"] [data-session-id="ses_1"]'),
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
    render(() => <WorkbenchBoard client={client} directory={directory} projectID={project()} />, document.body),
  )
  await waitFor(() => calls === 1, "first snapshot")
  setProject("proj_2")
  await waitFor(() => !!document.querySelector('[data-session-id="ses_new"]'), "second snapshot")
  pending.resolve({ data: [session("ses_old", "Old", { projectID: "proj_1" })] })
  await Bun.sleep(30)

  expect(document.querySelector('[data-session-id="ses_old"]')).toBeNull()
  expect(document.querySelector('[data-session-id="ses_new"]')).not.toBeNull()
})

test("a failed action keeps the card and surfaces the action error", async () => {
  const { client } = createBoardClient({ sessions: [session("ses_live", "Live")] })
  ;(client.session.update as unknown as () => Promise<unknown>) = async () => {
    throw new Error("boom")
  }
  mount(client)
  await waitFor(() => !!document.querySelector('[data-session-id="ses_live"]'))

  document.querySelector<HTMLButtonElement>('[data-action="home-archive"][data-session-id="ses_live"]')!.click()
  await waitFor(() => !!document.querySelector(".workbench-home-board-alert"))
  expect(document.querySelector('[data-session-id="ses_live"]')).not.toBeNull()
})
