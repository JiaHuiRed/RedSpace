import { expect, test } from "bun:test"
import type { Event, Message, OpencodeClient, Part, Session, ToolPart } from "@redcode-ai/sdk/v2/client"
import { render } from "solid-js/web"
import { clearMessageWindow } from "@/context/message-window"
import { pathKey } from "@/utils/path-key"
import { ChildSessionPane } from "./child-session"
import { childSessionID } from "./child-session-id"
import type { SessionEventSource } from "./session-feed"

type Row = { info: Message; parts: Part[] }
type Job = { id: string; type: string; title?: string; status: "running" | "completed" | "error" | "cancelled"; sessionID?: string }
type SteerParams = { sessionID: string; message: string; requestID: string; directory?: string }
type SteerResult = { data?: { messageID?: string; state?: "queued" | "delivered" } }

let serial = 0

function ids() {
  const n = ++serial
  return {
    server: `srv_child_${n}`,
    parentDirectory: `D:/parent-${n}`,
    childDirectory: `D:/isolated-${n}`,
    parentID: `ses_parent_${n}`,
    childID: `ses_child_${n}`,
  }
}

function session(input: {
  id: string
  projectID: string
  directory: string
  title: string
  parentID?: string
  agent?: string
}) {
  return {
    ...input,
    slug: input.id,
    version: "test",
    time: { created: 1, updated: 1 },
  } as unknown as Session
}

function textPart(sessionID: string, messageID: string, id: string, text: string, metadata?: Record<string, unknown>): Part {
  return { id, sessionID, messageID, type: "text", text, ...(metadata ? { metadata } : {}) } as Part
}

function row(sessionID: string, id: string, role: "user" | "assistant", text: string, created: number): Row {
  return {
    info: {
      id,
      sessionID,
      role,
      time: role === "assistant" ? { created, completed: created + 1 } : { created },
    } as unknown as Message,
    parts: [textPart(sessionID, id, `prt_${id}`, text)],
  }
}

function updateEvent(info: Message): Event {
  return { id: `evt_m_${info.id}_${info.sessionID}`, type: "message.updated", properties: { info } } as Event
}

function partEvent(part: Part): Event {
  return { id: `evt_p_${part.id}`, type: "message.part.updated", properties: { part } } as Event
}

function leakEvents(sessionID: string, id: string, text: string, created: number): Event[] {
  const info = {
    id,
    sessionID,
    role: "assistant",
    time: { created, completed: created + 1 },
  } as unknown as Message
  return [updateEvent(info), partEvent(textPart(sessionID, id, `prt_${id}`, text))]
}

function notFound() {
  return Object.assign(new Error("not found"), { cause: { status: 404 } })
}

function createSource() {
  const subscriptions: {
    directory: string
    event: (value: Event) => void
    connected: () => void
    closed: boolean
  }[] = []
  const source: SessionEventSource = {
    listen(directory, event, connected) {
      const subscription = { directory, event, connected, closed: false }
      subscriptions.push(subscription)
      return () => {
        subscription.closed = true
      }
    },
  }
  return {
    source,
    subscriptions,
    emit(directory: string, payload: Event) {
      for (const subscription of subscriptions) {
        if (subscription.closed) continue
        if (pathKey(subscription.directory) !== pathKey(directory)) continue
        subscription.event(payload)
      }
    },
    connect(directory: string) {
      for (const subscription of subscriptions) {
        if (subscription.closed) continue
        if (pathKey(subscription.directory) !== pathKey(directory)) continue
        subscription.connected()
      }
    },
  }
}

function createFixture(input: {
  parent: Session
  child: Session
  children?: Session[]
  rows?: Row[]
  jobs?: Job[]
}) {
  const calls = {
    get: [] as { sessionID: string; directory?: string }[],
    children: [] as { sessionID: string; directory?: string }[],
    messages: [] as { sessionID: string; directory?: string }[],
    message: [] as string[],
    lists: 0,
    steer: [] as SteerParams[],
    prompt: 0,
    abort: 0,
    cancel: 0,
    globalEvent: 0,
  }
  const state = {
    parent: input.parent,
    child: input.child,
    children: input.children ?? [input.child],
    rows: input.rows ?? [],
    jobs: input.jobs ?? [],
    steer: (async () => ({ data: { messageID: "msg_steer_default", state: "queued" as const } })) as (
      params: SteerParams,
    ) => Promise<SteerResult>,
  }
  const client = {
    session: {
      get: async (params: { sessionID: string; directory?: string }) => {
        calls.get.push({ sessionID: params.sessionID, directory: params.directory })
        if (params.sessionID === state.parent.id) return { data: state.parent }
        if (params.sessionID === state.child.id) return { data: state.child }
        throw notFound()
      },
      children: async (params: { sessionID: string; directory?: string }) => {
        calls.children.push({ sessionID: params.sessionID, directory: params.directory })
        return { data: state.children }
      },
      changes: async () => ({
        data: { latest: 0, oldest: 0, cursor: 0, changes: [], hasMore: false, reset: false },
      }),
      messages: async (params: { sessionID: string; directory?: string }) => {
        calls.messages.push({ sessionID: params.sessionID, directory: params.directory })
        return { data: state.rows, response: { headers: new Headers() } }
      },
      message: async (params: { messageID: string }) => {
        calls.message.push(params.messageID)
        const found = state.rows.find((item) => item.info.id === params.messageID)
        if (!found) throw notFound()
        return { data: { info: found.info, parts: found.parts } }
      },
      prompt: async () => {
        calls.prompt++
        throw new Error("child pane must not prompt the child session")
      },
      abort: async () => {
        calls.abort++
      },
    },
    background: {
      list: async () => {
        calls.lists++
        return { data: state.jobs }
      },
      steer: async (params: SteerParams) => {
        calls.steer.push(params)
        return state.steer(params)
      },
      cancel: async () => {
        calls.cancel++
      },
    },
    global: {
      event: async () => {
        calls.globalEvent++
        throw new Error("child pane must use the host source")
      },
    },
  } as unknown as OpencodeClient
  const source = createSource()
  return { client, calls, state, source }
}

type Fixture = ReturnType<typeof createFixture>

type Mounted = { root: HTMLDivElement; unmount: () => void }

function mount(fixture: Fixture, identity: ReturnType<typeof ids>): Mounted {
  const root = document.createElement("div")
  document.body.append(root)
  const dispose = render(
    () => (
      <ChildSessionPane
        client={fixture.client}
        serverKey={identity.server}
        directory={identity.parentDirectory}
        parentID={identity.parentID}
        childID={identity.childID}
        source={fixture.source.source}
        networkGeneration={0}
      />
    ),
    root,
  )
  let mounted = true
  return {
    root,
    unmount: () => {
      if (!mounted) return
      mounted = false
      dispose()
      root.remove()
    },
  }
}

async function waitFor(assertion: () => boolean, label: string, timeout = 6000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (assertion()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`timed out waiting for ${label}`)
}

const tick = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms))

function typeInto(textarea: HTMLTextAreaElement, value: string) {
  textarea.value = value
  textarea.dispatchEvent(new InputEvent("input", { bubbles: true, data: value, inputType: "insertText" }))
}

function disconnect(view: Mounted, identity: ReturnType<typeof ids>) {
  view.unmount()
  clearMessageWindow(identity.childDirectory, identity.childID)
}

test("validates a real child and reads its returned isolated worktree directory", async () => {
  const identity = ids()
  const parent = session({
    id: identity.parentID,
    projectID: "proj_shared",
    directory: identity.parentDirectory,
    title: "Parent conversation",
  })
  const child = session({
    id: identity.childID,
    parentID: identity.parentID,
    projectID: "proj_shared",
    directory: identity.childDirectory,
    title: "Explore task",
    agent: "execute",
  })
  const fixture = createFixture({
    parent,
    child,
    rows: [
      row(child.id, "msg_prompt", "user", "Find the failing test", 1),
      row(child.id, "msg_answer", "assistant", "Found it in the parser", 2),
    ],
    jobs: [{ id: "job_1", type: "task", sessionID: child.id, status: "running" }],
  })
  const view = mount(fixture, identity)
  try {
    await waitFor(() => view.root.textContent?.includes("Found it in the parser") === true, "child transcript")
    expect(fixture.calls.get.map((item) => item.sessionID)).toEqual([identity.parentID, identity.childID])
    expect(fixture.calls.get.every((item) => item.directory === identity.parentDirectory)).toBe(true)
    expect(fixture.calls.children).toEqual([{ sessionID: identity.parentID, directory: identity.parentDirectory }])
    expect(fixture.calls.messages[0]).toMatchObject({
      sessionID: identity.childID,
      directory: identity.childDirectory,
    })
    // 宿主 SSE 只观察子会话目录；父目录和兄弟会话事件不进入这个面板。
    expect(fixture.source.subscriptions.map((item) => item.directory)).toEqual([identity.childDirectory])
    expect(fixture.calls.globalEvent).toBe(0)

    fixture.source.emit(identity.parentDirectory, updateEvent({
      id: "msg_parent_leak",
      sessionID: identity.parentID,
      role: "assistant",
      time: { created: 3 },
    } as unknown as Message))
    for (const event of leakEvents("ses_sibling", "msg_sibling_leak", "sibling leak", 4)) {
      fixture.source.emit(identity.childDirectory, event)
    }
    await tick()
    expect(view.root.textContent).not.toContain("sibling leak")
    expect(view.root.textContent).toContain("Found it in the parser")
  } finally {
    disconnect(view, identity)
  }
})

test("rejects a session that is not a registered child of the current parent and project", async () => {
  const identity = ids()
  const parent = session({
    id: identity.parentID,
    projectID: "proj_a",
    directory: identity.parentDirectory,
    title: "Parent",
  })

  const wrongParent = session({
    id: identity.childID,
    parentID: "ses_other_parent",
    projectID: "proj_a",
    directory: identity.childDirectory,
    title: "Not this parent's child",
  })
  const first = createFixture({ parent, child: wrongParent, children: [wrongParent] })
  const firstView = mount(first, identity)
  try {
    await waitFor(() => firstView.root.textContent?.includes("doesn't belong") === true, "invalid parent")
    expect(first.calls.messages.length).toBe(0)
    expect(first.source.subscriptions.length).toBe(0)
  } finally {
    disconnect(firstView, identity)
  }

  const crossProject = session({
    id: identity.childID,
    parentID: identity.parentID,
    projectID: "proj_b",
    directory: identity.childDirectory,
    title: "Other project child",
  })
  const second = createFixture({ parent, child: crossProject, children: [crossProject] })
  const secondView = mount(second, identity)
  try {
    await waitFor(() => secondView.root.textContent?.includes("doesn't belong") === true, "invalid project")
    expect(second.calls.messages.length).toBe(0)
  } finally {
    disconnect(secondView, identity)
  }

  const unregistered = session({
    id: identity.childID,
    parentID: identity.parentID,
    projectID: "proj_a",
    directory: identity.childDirectory,
    title: "Missing from children",
  })
  const third = createFixture({ parent, child: unregistered, children: [] })
  const thirdView = mount(third, identity)
  try {
    await waitFor(() => thirdView.root.textContent?.includes("doesn't belong") === true, "invalid membership")
    expect(third.calls.messages.length).toBe(0)
  } finally {
    disconnect(thirdView, identity)
  }
})

test("steer sends only on demand, reuses real receipts and never cancels the task on close", async () => {
  const identity = ids()
  const parent = session({
    id: identity.parentID,
    projectID: "proj_steer",
    directory: identity.parentDirectory,
    title: "Parent",
  })
  const child = session({
    id: identity.childID,
    parentID: identity.parentID,
    projectID: "proj_steer",
    directory: identity.childDirectory,
    title: "Steerable task",
    agent: "execute",
  })
  const fixture = createFixture({
    parent,
    child,
    rows: [row(child.id, "msg_prompt", "user", "Run the suite", 1)],
    jobs: [{ id: "job_steer", type: "task", sessionID: child.id, status: "running" }],
  })
  fixture.state.steer = async () => ({ data: { messageID: "msg_steer_receipt", state: "queued" } })
  const view = mount(fixture, identity)
  try {
    await waitFor(() => view.root.textContent?.includes("Run the suite") === true, "transcript ready")
    await waitFor(() => view.root.textContent?.includes("Running") === true, "running task state")
    const textarea = view.root.querySelector<HTMLTextAreaElement>('[data-slot="draft"]')!
    const send = view.root.querySelector<HTMLButtonElement>('[data-action="send-child-guidance"]')!
    expect(send.disabled).toBe(true)

    typeInto(textarea, "Check the failing parser case first")
    await waitFor(() => !send.disabled, "send enabled")
    send.click()
    await waitFor(() => fixture.calls.steer.length === 1, "steer call")
    expect(fixture.calls.steer[0]).toMatchObject({
      sessionID: child.id,
      message: "Check the failing parser case first",
      directory: identity.parentDirectory,
    })
    expect(fixture.calls.steer[0]!.requestID.length).toBeGreaterThan(0)
    await waitFor(() => view.root.textContent?.includes("Queued:") === true, "queued receipt")
    expect(textarea.value).toBe("")

    // 回执以持久化消息的 delivery 为准：排队 → 送达会跟着真实事件更新。
    fixture.source.emit(identity.childDirectory, updateEvent({
      id: "msg_steer_receipt",
      sessionID: child.id,
      role: "user",
      time: { created: 9 },
      delivery: "delivered",
    } as unknown as Message))
    await waitFor(() => view.root.textContent?.includes("Delivered:") === true, "delivered receipt")

    const steerCalls = fixture.calls.steer.length
    view.unmount()
    await tick(80)
    expect(fixture.calls.steer.length).toBe(steerCalls)
    expect(fixture.calls.abort).toBe(0)
    expect(fixture.calls.cancel).toBe(0)
    expect(fixture.calls.prompt).toBe(0)
    expect(fixture.source.subscriptions[0]?.closed).toBe(true)
  } finally {
    disconnect(view, identity)
  }
})

test("a completed or Explore task can't be steered and does not poll forever", async () => {
  const identity = ids()
  const parent = session({
    id: identity.parentID,
    projectID: "proj_ended",
    directory: identity.parentDirectory,
    title: "Parent",
  })
  const child = session({
    id: identity.childID,
    parentID: identity.parentID,
    projectID: "proj_ended",
    directory: identity.childDirectory,
    title: "Explore result",
    agent: "explore",
  })
  const fixture = createFixture({
    parent,
    child,
    rows: [row(child.id, "msg_prompt", "user", "Find it", 1), row(child.id, "msg_answer", "assistant", "Found", 2)],
    jobs: [{ id: "job_done", type: "task", sessionID: child.id, status: "completed" }],
  })
  const view = mount(fixture, identity)
  try {
    await waitFor(() => view.root.textContent?.includes("Ended · completed") === true, "ended state")
    expect(view.root.textContent).toContain("Explore can't be resumed")
    const textarea = view.root.querySelector<HTMLTextAreaElement>('[data-slot="draft"]')!
    typeInto(textarea, "Try again")
    const send = view.root.querySelector<HTMLButtonElement>('[data-action="send-child-guidance"]')!
    await tick(30)
    expect(send.disabled).toBe(true)
    send.click()
    await tick(30)
    expect(fixture.calls.steer.length).toBe(0)
    expect(fixture.calls.prompt).toBe(0)

    // 已完成任务只在挂载时读一次任务表，不再每 2 秒轮询。
    await waitFor(() => fixture.calls.lists === 1, "initial job read")
    await tick(2300)
    expect(fixture.calls.lists).toBe(1)
  } finally {
    disconnect(view, identity)
  }
})

test("polling stops after a running job completes", async () => {
  const identity = ids()
  const parent = session({
    id: identity.parentID,
    projectID: "proj_poll",
    directory: identity.parentDirectory,
    title: "Parent",
  })
  const child = session({
    id: identity.childID,
    parentID: identity.parentID,
    projectID: "proj_poll",
    directory: identity.childDirectory,
    title: "Long task",
    agent: "execute",
  })
  const fixture = createFixture({
    parent,
    child,
    rows: [row(child.id, "msg_prompt", "user", "Work", 1)],
    jobs: [{ id: "job_poll", type: "task", sessionID: child.id, status: "running" }],
  })
  const view = mount(fixture, identity)
  try {
    await waitFor(() => view.root.textContent?.includes("Running") === true, "running state")
    expect(fixture.calls.lists).toBe(1)
    fixture.state.jobs = [{ id: "job_poll", type: "task", sessionID: child.id, status: "completed" }]
    await waitFor(() => fixture.calls.lists === 2, "one poll while running", 4000)
    await waitFor(() => view.root.textContent?.includes("Ended · completed") === true, "polled end state")
    await tick(2300)
    expect(fixture.calls.lists).toBe(2)
  } finally {
    disconnect(view, identity)
  }
})

test("an in-flight steer is not resent or cancelled on close and is reconciled from real metadata", async () => {
  const identity = ids()
  const parent = session({
    id: identity.parentID,
    projectID: "proj_unknown",
    directory: identity.parentDirectory,
    title: "Parent",
  })
  const child = session({
    id: identity.childID,
    parentID: identity.parentID,
    projectID: "proj_unknown",
    directory: identity.childDirectory,
    title: "Steer unknown",
    agent: "execute",
  })
  const fixture = createFixture({
    parent,
    child,
    rows: [row(child.id, "msg_prompt", "user", "Investigate", 1)],
    jobs: [{ id: "job_unknown", type: "task", sessionID: child.id, status: "running" }],
  })
  let rejectSteer: ((reason: unknown) => void) | undefined
  fixture.state.steer = () =>
    new Promise<SteerResult>((_, reject) => {
      rejectSteer = reject
    })
  const first = mount(fixture, identity)
  await waitFor(() => first.root.textContent?.includes("Investigate") === true, "transcript")
  await waitFor(() => first.root.textContent?.includes("Running") === true, "running state")
  const textarea = first.root.querySelector<HTMLTextAreaElement>('[data-slot="draft"]')!
  typeInto(textarea, "Keep the draft after the unknown result")
  await waitFor(
    () => first.root.querySelector<HTMLButtonElement>('[data-action="send-child-guidance"]')!.disabled === false,
    "send enabled",
  )
  first.root.querySelector<HTMLButtonElement>('[data-action="send-child-guidance"]')!.click()
  await waitFor(() => fixture.calls.steer.length === 1, "steer in flight")
  const request = fixture.calls.steer[0]!
  first.unmount()
  rejectSteer?.(new Error("network down"))
  await tick(80)
  expect(fixture.calls.steer.length).toBe(1)
  expect(fixture.calls.cancel).toBe(0)
  expect(fixture.calls.abort).toBe(0)
  expect(fixture.calls.prompt).toBe(0)

  // 重开时服务端实际已落库：子消息的 task_steer.request_id 证明投递，恢复真实回执且不重发。
  fixture.state.rows = [
    ...fixture.state.rows,
    {
      info: {
        id: "msg_steer_recovered",
        sessionID: child.id,
        role: "user",
        time: { created: 20 },
        delivery: "queued",
      } as unknown as Message,
      parts: [
        textPart(child.id, "msg_steer_recovered", "prt_steer_recovered", request.message, {
          task_steer: {
            request_id: request.requestID,
            parent_session_id: identity.parentID,
            source: "user",
          },
        }),
      ],
    },
  ]
  const second = mount(fixture, identity)
  try {
    fixture.state.steer = async () => ({ data: { messageID: "msg_steer_second", state: "queued" } })
    await waitFor(() => second.root.textContent?.includes("Last guidance") === true, "recovered receipt")
    await waitFor(() => second.root.textContent?.includes("Queued:") === true, "recovered queued state")
    expect(second.root.textContent).not.toContain("send result is unknown")
    expect(second.root.querySelector<HTMLTextAreaElement>('[data-slot="draft"]')!.value).toBe("")
    expect(fixture.calls.steer.length).toBe(1)
    const secondTextarea = second.root.querySelector<HTMLTextAreaElement>('[data-slot="draft"]')!
    typeInto(secondTextarea, "A new explicit message")
    const send = second.root.querySelector<HTMLButtonElement>('[data-action="send-child-guidance"]')!
    await waitFor(() => !send.disabled, "new send enabled")
    send.click()
    await waitFor(() => fixture.calls.steer.length === 2, "explicit second steer")
    expect(fixture.calls.steer[1]!.requestID).not.toBe(request.requestID)
  } finally {
    disconnect(second, identity)
  }
})

test("childSessionID reads task metadata only, never output text", () => {
  const base = {
    id: "prt_task",
    sessionID: "ses_parent",
    messageID: "msg_parent",
    type: "tool" as const,
    callID: "call_1",
    tool: "task",
  }
  const running = {
    ...base,
    state: { status: "running" as const, input: {}, metadata: { sessionId: " ses_child_1 " } },
  } as unknown as ToolPart
  expect(childSessionID(running)).toBe("ses_child_1")

  const completed = {
    ...base,
    metadata: { sessionID: "ses_child_2" },
    state: {
      status: "completed" as const,
      input: {},
      output: "session ses_child_3",
      title: "done",
      metadata: {},
      time: { start: 1, end: 2 },
    },
  } as unknown as ToolPart
  expect(childSessionID(completed)).toBe("ses_child_2")

  const textOnly = {
    ...base,
    state: {
      status: "completed" as const,
      input: {},
      output: "child session: ses_child_4",
      title: "done",
      metadata: {},
      time: { start: 1, end: 2 },
    },
  } as unknown as ToolPart
  expect(childSessionID(textOnly)).toBeUndefined()

  const otherTool = { ...running, tool: "bash" } as unknown as ToolPart
  expect(childSessionID(otherTool)).toBeUndefined()

  const pending = {
    ...base,
    state: { status: "pending" as const, input: {}, raw: '{"sessionId":"ses_child_5"}' },
  } as unknown as ToolPart
  expect(childSessionID(pending)).toBeUndefined()
})
