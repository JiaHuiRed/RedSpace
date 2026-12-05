import { expect, test } from "bun:test"
import type {
  Event,
  OpencodeClient,
  PermissionRequest,
  QuestionRequest,
  Session,
  SessionStatus,
} from "@redcode-ai/sdk/v2/client"
import { createSignal } from "solid-js"
import { render } from "solid-js/web"
import type { SessionFeed } from "./session-feed"
import { SessionControls } from "./session-controls"

const directory = "C:\\gui-v2\\session-controls"
const sessionID = "ses_controls"

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(assertion: () => boolean, label: string, timeout = 4000) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if (assertion()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`timed out waiting for ${label}`)
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createFeed() {
  const eventListeners = new Set<(event: Event) => void>()
  const connectedListeners = new Set<() => void>()
  const feed: SessionFeed = {
    get rows() {
      return []
    },
    get status(): SessionFeed["status"] {
      return "ready"
    },
    get more() {
      return false
    },
    get loadingOlder() {
      return false
    },
    get newer() {
      return false
    },
    get lastError() {
      return undefined
    },
    async loadOlder() {},
    async loadLatest() {},
    retry() {},
    subscribe(listener) {
      eventListeners.add(listener)
      return () => {
        eventListeners.delete(listener)
      }
    },
    subscribeConnected(listener) {
      connectedListeners.add(listener)
      return () => {
        connectedListeners.delete(listener)
      }
    },
  }
  return {
    feed,
    push(payload: Event) {
      for (const listener of [...eventListeners]) listener(payload)
    },
    connect() {
      for (const listener of [...connectedListeners]) listener()
    },
    counts() {
      return { events: eventListeners.size, connected: connectedListeners.size }
    },
  }
}

function permission(id: string, owner = sessionID, always = ["**/*.ts"]): PermissionRequest {
  return {
    id,
    sessionID: owner,
    permission: "bash",
    patterns: [`src/${id}.ts`],
    metadata: {},
    always,
  }
}

function question(id: string, owner = sessionID, overrides: Partial<QuestionRequest> = {}): QuestionRequest {
  return {
    id,
    sessionID: owner,
    questions: [
      {
        question: "Which files?",
        header: "Files",
        options: [
          { label: "A", description: "alpha" },
          { label: "B", description: "beta" },
        ],
        multiple: true,
        custom: true,
      },
    ],
    ...overrides,
  }
}

function statusEvent(target: string, status: SessionStatus): Event {
  return { id: `evt_status_${target}_${Date.now()}`, type: "session.status", properties: { sessionID: target, status } }
}

function askedEvent(request: PermissionRequest): Event {
  return { id: `evt_asked_${request.id}`, type: "permission.asked", properties: request }
}

function repliedEvent(requestID: string, owner = sessionID): Event {
  return {
    id: `evt_replied_${requestID}`,
    type: "permission.replied",
    properties: { sessionID: owner, requestID, reply: "once" },
  }
}

type CallOptions = { signal?: AbortSignal }
type PermissionListHandler = (
  params: { directory?: string },
  options?: CallOptions,
) => Promise<{ data: PermissionRequest[] }>
type QuestionListHandler = (
  params: { directory?: string },
  options?: CallOptions,
) => Promise<{ data: QuestionRequest[] }>
type StatusHandler = (
  params: { directory?: string },
  options?: CallOptions,
) => Promise<{ data: Record<string, SessionStatus> }>
type SessionGetHandler = (
  params: { directory?: string; sessionID: string },
  options?: CallOptions,
) => Promise<{ data: Session }>

function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(new DOMException("aborted", "AbortError"))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DOMException("aborted", "AbortError"))
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener("abort", onAbort)
        reject(error)
      },
    )
  })
}

function createClient(
  input: {
    permissions?: PermissionRequest[]
    questions?: QuestionRequest[]
    status?: Record<string, SessionStatus>
    sessions?: Record<string, Session | undefined>
  } = {},
) {
  const state = {
    permissions: input.permissions ?? [],
    questions: input.questions ?? [],
    status: input.status ?? {},
    sessions: input.sessions ?? {},
  }
  const calls = {
    permissionList: [] as { directory?: string }[],
    questionList: [] as { directory?: string }[],
    permissionReply: [] as { requestID: string; directory?: string; reply?: string }[],
    questionReply: [] as { requestID: string; directory?: string; answers?: string[][] }[],
    questionReject: [] as { requestID: string; directory?: string }[],
    status: [] as { directory?: string }[],
    abort: [] as { sessionID: string; directory?: string }[],
    sessionGet: [] as string[],
  }
  const handlers: {
    permissionList?: PermissionListHandler
    questionList?: QuestionListHandler
    permissionReply?: (params: { requestID: string; directory?: string; reply?: string }) => Promise<unknown>
    questionReply?: (params: {
      requestID: string
      directory?: string
      answers?: string[][]
    }) => Promise<unknown>
    questionReject?: (params: { requestID: string; directory?: string }) => Promise<unknown>
    status?: StatusHandler
    abort?: (params: { sessionID: string; directory?: string }) => Promise<unknown>
    sessionGet?: SessionGetHandler
  } = {}

  const client = {
    permission: {
      list: async (params: { directory?: string }, options?: CallOptions) => {
        calls.permissionList.push(params)
        return handlers.permissionList ? handlers.permissionList(params, options) : { data: state.permissions }
      },
      reply: async (params: { requestID: string; directory?: string; reply?: string }) => {
        calls.permissionReply.push(params)
        return handlers.permissionReply ? handlers.permissionReply(params) : { data: true }
      },
    },
    question: {
      list: async (params: { directory?: string }, options?: CallOptions) => {
        calls.questionList.push(params)
        return handlers.questionList ? handlers.questionList(params, options) : { data: state.questions }
      },
      reply: async (params: { requestID: string; directory?: string; answers?: string[][] }) => {
        calls.questionReply.push(params)
        return handlers.questionReply ? handlers.questionReply(params) : { data: true }
      },
      reject: async (params: { requestID: string; directory?: string }) => {
        calls.questionReject.push(params)
        return handlers.questionReject ? handlers.questionReject(params) : { data: true }
      },
    },
    session: {
      status: async (params: { directory?: string }, options?: CallOptions) => {
        calls.status.push(params)
        return handlers.status ? handlers.status(params, options) : { data: state.status }
      },
      abort: async (params: { sessionID: string; directory?: string }) => {
        calls.abort.push(params)
        return handlers.abort ? handlers.abort(params) : { data: true }
      },
      get: async (params: { directory?: string; sessionID: string }, options?: CallOptions) => {
        calls.sessionGet.push(params.sessionID)
        if (handlers.sessionGet) return handlers.sessionGet(params, options)
        const row = state.sessions[params.sessionID]
        if (!row) throw Object.assign(new Error("not found"), { cause: { status: 404 } })
        return { data: row }
      },
    },
  } as unknown as OpencodeClient

  return { client, calls, state, handlers }
}

function mount(
  client: OpencodeClient,
  feed: SessionFeed,
  options: { sessionID?: string; onRunningChange?: (running: boolean) => void } = {},
) {
  const root = document.createElement("div")
  document.body.append(root)
  const dispose = render(
    () => (
      <SessionControls
        client={client}
        directory={directory}
        sessionID={options.sessionID ?? sessionID}
        feed={feed}
        onRunningChange={options.onRunningChange}
      />
    ),
    root,
  )
  return {
    root,
    dispose() {
      dispose()
      root.remove()
    },
  }
}

function mountSwitchable(
  client: OpencodeClient,
  feed: SessionFeed,
  options: { onRunningChange?: (running: boolean) => void } = {},
) {
  const root = document.createElement("div")
  document.body.append(root)
  const [session, setSession] = createSignal(sessionID)
  const dispose = render(
    () => (
      <SessionControls
        client={client}
        directory={directory}
        sessionID={session()}
        feed={feed}
        onRunningChange={options.onRunningChange}
      />
    ),
    root,
  )
  return {
    root,
    switchTo: setSession,
    dispose() {
      dispose()
      root.remove()
    },
  }
}

const card = (root: HTMLElement, kind: "permission" | "question", id: string) =>
  root.querySelector(`[data-slot="${kind}"][data-request-id="${id}"]`) as HTMLElement | null

const action = (root: HTMLElement, name: string) =>
  root.querySelector(`[data-action="${name}"]`) as HTMLButtonElement | null

const actionIn = (scope: HTMLElement, name: string) =>
  scope.querySelector(`[data-action="${name}"]`) as HTMLButtonElement | null

function click(element: HTMLElement | null) {
  expect(element).not.toBeNull()
  element!.click()
}

function typeInto(element: HTMLTextAreaElement, value: string) {
  element.value = value
  element.dispatchEvent(new InputEvent("input", { bubbles: true, data: value, inputType: "insertText" }))
}

test("recovers pending requests on open, scopes always to a non-empty persistent range, and shows stop for busy", async () => {
  const feed = createFeed()
  const harness = createClient({
    permissions: [
      permission("per_self"),
      permission("per_once_only", sessionID, []),
      permission("per_foreign", "ses_foreign"),
    ],
    questions: [question("q_self")],
    status: { [sessionID]: { type: "busy", since: 1 } },
  })
  const view = mount(harness.client, feed.feed)
  try {
    await waitFor(() => !!card(view.root, "permission", "per_self"), "current permission")
    await waitFor(() => !!card(view.root, "question", "q_self"), "current question")
    expect(card(view.root, "permission", "per_foreign")).toBeNull()
    expect(harness.calls.permissionList[0]).toMatchObject({ directory })
    expect(harness.calls.questionList[0]).toMatchObject({ directory })

    const limited = card(view.root, "permission", "per_self")!
    expect(limited.querySelector('[data-slot="patterns"]')?.textContent).toContain("src/per_self.ts")
    expect(limited.querySelector('[data-slot="always-patterns"]')?.textContent).toContain("**/*.ts")
    expect(actionIn(limited, "permission-always")).not.toBeNull()
    expect(actionIn(limited, "permission-once")).not.toBeNull()
    expect(actionIn(limited, "permission-reject")).not.toBeNull()

    // 没有 always 范围时不提供持久选项，只保留一次/拒绝。
    const onceOnly = card(view.root, "permission", "per_once_only")!
    expect(onceOnly.querySelector('[data-slot="always-patterns"]')).toBeNull()
    expect(actionIn(onceOnly, "permission-always")).toBeNull()
    expect(actionIn(onceOnly, "permission-once")).not.toBeNull()
    expect(actionIn(onceOnly, "permission-reject")).not.toBeNull()

    expect(action(view.root, "stop-session")).not.toBeNull()
  } finally {
    view.dispose()
  }
})

test("permission once/always/reject map to the server reply and a failure needs an explicit retry", async () => {
  const feed = createFeed()
  const harness = createClient({
    permissions: [permission("per_once"), permission("per_always"), permission("per_reject"), permission("per_fail")],
  })
  let fail = true
  harness.handlers.permissionReply = async (params) => {
    if (params.requestID === "per_fail" && fail) throw new Error("network")
    return { data: true }
  }
  const view = mount(harness.client, feed.feed)
  try {
    await waitFor(() => !!card(view.root, "permission", "per_once"), "permissions")

    click(actionIn(card(view.root, "permission", "per_once")!, "permission-once"))
    await waitFor(() => harness.calls.permissionReply.length === 1, "once reply")
    expect(harness.calls.permissionReply[0]).toMatchObject({ requestID: "per_once", directory, reply: "once" })
    await waitFor(() => !card(view.root, "permission", "per_once"), "once removed")

    click(actionIn(card(view.root, "permission", "per_always")!, "permission-always"))
    await waitFor(() => harness.calls.permissionReply.length === 2, "always reply")
    expect(harness.calls.permissionReply[1]).toMatchObject({ requestID: "per_always", reply: "always" })

    click(actionIn(card(view.root, "permission", "per_reject")!, "permission-reject"))
    await waitFor(() => harness.calls.permissionReply.length === 3, "reject reply")
    expect(harness.calls.permissionReply[2]).toMatchObject({ requestID: "per_reject", reply: "reject" })

    // 失败可见、请求留在原位，且不会自动重发。
    click(actionIn(card(view.root, "permission", "per_fail")!, "permission-once"))
    await waitFor(() => !!card(view.root, "permission", "per_fail")?.querySelector('[data-slot="request-error"]'), "failure")
    await tick(120)
    expect(harness.calls.permissionReply.filter((call) => call.requestID === "per_fail")).toHaveLength(1)
    expect(card(view.root, "permission", "per_fail")).not.toBeNull()

    // 只有用户再次点击才重试。
    fail = false
    click(actionIn(card(view.root, "permission", "per_fail")!, "permission-once"))
    await waitFor(
      () => harness.calls.permissionReply.filter((call) => call.requestID === "per_fail").length === 2,
      "explicit retry",
    )
    await waitFor(() => !card(view.root, "permission", "per_fail"), "failure cleared")
  } finally {
    view.dispose()
  }
})

test("shows the proposed edit diff lazily with a bounded preview and never dumps metadata", async () => {
  const feed = createFeed()
  const diff = [
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1 +1 @@",
    "-old",
    "+new",
    ...Array.from({ length: 405 }, (_, index) => `+generated ${index}`),
  ].join("\n")
  const edit = permission("per_edit", sessionID, ["*"])
  edit.permission = "edit"
  edit.metadata = { filepath: "C:\\src\\a.ts", diff, unrelated: { secret: "METADATA_SECRET" } }
  const harness = createClient({ permissions: [edit] })
  const view = mount(harness.client, feed.feed)
  try {
    await waitFor(() => !!card(view.root, "permission", "per_edit"), "edit permission")
    const request = card(view.root, "permission", "per_edit")!

    // 未展开：正文没有插入 DOM，也没有把 metadata 的其余字段 stringify 出来。
    expect(request.querySelector('[data-slot="diff-body"]')).toBeNull()
    expect(request.textContent).not.toContain("METADATA_SECRET")

    click(request.querySelector('[data-slot="diff-toggle"]') as HTMLElement)
    await waitFor(() => !!request.querySelector('[data-slot="diff-body"]'), "diff body")
    expect(request.querySelector('[data-slot="diff-body"]')?.textContent).toContain("+new")
    expect(request.querySelector('[data-slot="diff-limit"]')).not.toBeNull()
    expect(request.querySelector('[data-slot="diff-body"]')?.textContent).not.toContain("generated 404")
    expect(request.textContent).not.toContain("METADATA_SECRET")

    click(request.querySelector('[data-slot="diff-toggle"]') as HTMLElement)
    await waitFor(() => !request.querySelector('[data-slot="diff-body"]'), "diff collapsed")
  } finally {
    view.dispose()
  }
})

test("question replies preserve multi-select and custom answers, and reject stays one click", async () => {
  const feed = createFeed()
  const single = question("q_single", sessionID, {
    questions: [
      {
        question: "Pick one",
        header: "One",
        options: [
          { label: "A", description: "alpha" },
          { label: "B", description: "beta" },
        ],
        multiple: false,
        custom: true,
      },
    ],
  })
  const harness = createClient({ questions: [question("q_multi"), single, question("q_reject")] })
  const view = mount(harness.client, feed.feed)
  try {
    await waitFor(() => !!card(view.root, "question", "q_multi"), "questions")

    const multi = card(view.root, "question", "q_multi")!
    const multiOptions = multi.querySelectorAll<HTMLElement>('[data-slot="question-option"]')
    multiOptions[0]!.click()
    multiOptions[1]!.click()
    typeInto(multi.querySelector('[data-slot="question-custom"]') as HTMLTextAreaElement, "custom")
    click(actionIn(multi, "question-reply"))
    await waitFor(() => harness.calls.questionReply.length === 1, "multi reply")
    expect(harness.calls.questionReply[0]).toMatchObject({
      requestID: "q_multi",
      directory,
      answers: [["A", "B", "custom"]],
    })
    await waitFor(() => !card(view.root, "question", "q_multi"), "multi removed")

    // 单选：选项与自定义回答互斥，最后一次输入的自定义文本才是答案。
    const singleCard = card(view.root, "question", "q_single")!
    singleCard.querySelectorAll<HTMLElement>('[data-slot="question-option"]')[0]!.click()
    typeInto(singleCard.querySelector('[data-slot="question-custom"]') as HTMLTextAreaElement, "typed")
    click(actionIn(singleCard, "question-reply"))
    await waitFor(() => harness.calls.questionReply.length === 2, "single reply")
    expect(harness.calls.questionReply[1]).toMatchObject({ requestID: "q_single", answers: [["typed"]] })

    click(actionIn(card(view.root, "question", "q_reject")!, "question-reject"))
    await waitFor(() => harness.calls.questionReject.length === 1, "question reject")
    expect(harness.calls.questionReject[0]).toMatchObject({ requestID: "q_reject", directory })
  } finally {
    view.dispose()
  }
})

test("stop is sent once and only clears after the server reports idle", async () => {
  const feed = createFeed()
  const harness = createClient({ status: { [sessionID]: { type: "busy", since: 1 } } })
  const view = mount(harness.client, feed.feed)
  try {
    await waitFor(() => !!action(view.root, "stop-session"), "stop button")
    click(action(view.root, "stop-session"))
    await waitFor(() => harness.calls.abort.length === 1, "abort")
    expect(harness.calls.abort[0]).toMatchObject({ sessionID, directory })
    await waitFor(() => action(view.root, "stop-session")?.disabled === true, "stopping")

    // 服务端仍在 busy/retry：受理 abort 不等于终态。
    feed.push(statusEvent(sessionID, { type: "retry", attempt: 1, message: "waiting", next: Date.now() + 1000 }))
    await tick(30)
    expect(action(view.root, "stop-session")).not.toBeNull()

    feed.push(statusEvent(sessionID, { type: "idle" }))
    await waitFor(() => action(view.root, "stop-session") === null, "stop cleared on idle")
    expect(harness.calls.abort).toHaveLength(1)
  } finally {
    view.dispose()
  }
})

test("a stale idle status snapshot cannot override a newer busy event", async () => {
  const feed = createFeed()
  const harness = createClient()
  const pending = deferred<{ data: Record<string, SessionStatus> }>()
  harness.handlers.status = () => pending.promise
  const view = mount(harness.client, feed.feed)
  try {
    await waitFor(() => harness.calls.status.length === 1, "initial status read")
    feed.push(statusEvent(sessionID, { type: "busy", since: 1 }))
    await waitFor(() => !!action(view.root, "stop-session"), "busy event applied")

    // 这次 GET 在 busy 事件之前发起，返回的 idle 是旧快照，不能抹掉新状态。
    pending.resolve({ data: {} })
    await tick(40)
    expect(action(view.root, "stop-session")).not.toBeNull()
  } finally {
    view.dispose()
  }
})

test("a stale busy status snapshot cannot resurrect the stop state after idle", async () => {
  const feed = createFeed()
  const harness = createClient()
  const pending = deferred<{ data: Record<string, SessionStatus> }>()
  harness.handlers.status = () => pending.promise
  const view = mount(harness.client, feed.feed)
  try {
    await waitFor(() => harness.calls.status.length === 1, "initial status read")
    feed.push(statusEvent(sessionID, { type: "busy", since: 1 }))
    await waitFor(() => !!action(view.root, "stop-session"), "busy")
    feed.push(statusEvent(sessionID, { type: "idle" }))
    await waitFor(() => action(view.root, "stop-session") === null, "idle")

    pending.resolve({ data: { [sessionID]: { type: "busy", since: 1 } } })
    await tick(40)
    expect(action(view.root, "stop-session")).toBeNull()
  } finally {
    view.dispose()
  }
})

test("reconnect recovers pending requests without duplicates and never revives a replied request", async () => {
  const feed = createFeed()
  const harness = createClient({ permissions: [permission("per_a")] })
  const view = mount(harness.client, feed.feed)
  try {
    await waitFor(() => !!card(view.root, "permission", "per_a"), "initial pending")
    harness.state.permissions = [permission("per_a"), permission("per_b")]
    feed.connect()
    await waitFor(() => !!card(view.root, "permission", "per_b"), "recovered")
    expect(harness.calls.permissionList.length).toBeGreaterThanOrEqual(2)
    expect(view.root.querySelectorAll('[data-slot="permission"][data-request-id="per_a"]')).toHaveLength(1)

    feed.push(repliedEvent("per_a"))
    await waitFor(() => !card(view.root, "permission", "per_a"), "replied removed")

    // 服务端快照仍带旧请求；settled 墓碑要压住它，只更新其余请求。
    harness.state.permissions = [permission("per_a"), permission("per_b")]
    feed.connect()
    await waitFor(() => harness.calls.permissionList.length >= 3, "second refresh")
    await tick(40)
    expect(card(view.root, "permission", "per_a")).toBeNull()
    expect(card(view.root, "permission", "per_b")).not.toBeNull()
  } finally {
    view.dispose()
  }
})

test("an ask that arrives while a slower list snapshot is in flight survives the older snapshot", async () => {
  const feed = createFeed()
  const harness = createClient()
  const pending = deferred<{ data: PermissionRequest[] }>()
  harness.handlers.permissionList = () => pending.promise
  const view = mount(harness.client, feed.feed)
  try {
    await waitFor(() => harness.calls.permissionList.length === 1, "list started")
    feed.push(askedEvent(permission("per_live")))
    await waitFor(() => !!card(view.root, "permission", "per_live"), "live ask")

    pending.resolve({ data: [permission("per_snapshot")] })
    await waitFor(() => !!card(view.root, "permission", "per_snapshot"), "snapshot applied")
    expect(card(view.root, "permission", "per_live")).not.toBeNull()
  } finally {
    view.dispose()
  }
})

test("in-flight results for A never populate B after the session switches", async () => {
  const feed = createFeed()
  const harness = createClient()
  const pendingA = deferred<{ data: PermissionRequest[] }>()
  let active = "ses_a"
  harness.handlers.permissionList = (params, options) => {
    if (active === "ses_a") return abortable(pendingA.promise, options?.signal)
    return Promise.resolve({ data: [permission("per_b", "ses_b")] })
  }
  const view = mountSwitchable(harness.client, feed.feed, {})
  try {
    await waitFor(() => harness.calls.permissionList.length === 1, "A list started")
    active = "ses_b"
    view.switchTo("ses_b")
    await waitFor(() => !!card(view.root, "permission", "per_b"), "B list")

    pendingA.resolve({ data: [permission("per_a", "ses_a")] })
    await tick(60)
    expect(card(view.root, "permission", "per_a")).toBeNull()
    expect(card(view.root, "permission", "per_b")).not.toBeNull()
  } finally {
    view.dispose()
  }
})

test("shows only the current session and verified descendants, and an unrelated 404 keeps the self list", async () => {
  const feed = createFeed()
  const harness = createClient({
    permissions: [
      permission("per_self"),
      permission("per_child", "ses_child"),
      permission("per_unknown", "ses_unknown"),
      permission("per_other", "ses_other"),
    ],
  })
  harness.handlers.sessionGet = async (params) => {
    if (params.sessionID === "ses_child") {
      return { data: { id: "ses_child", parentID: sessionID } as unknown as Session }
    }
    if (params.sessionID === "ses_other") {
      return { data: { id: "ses_other", parentID: "ses_root" } as unknown as Session }
    }
    throw Object.assign(new Error("not found"), { cause: { status: 404 } })
  }
  const view = mount(harness.client, feed.feed)
  try {
    await waitFor(() => !!card(view.root, "permission", "per_self"), "self")
    await waitFor(() => !!card(view.root, "permission", "per_child"), "child")
    expect(card(view.root, "permission", "per_unknown")).toBeNull()
    expect(card(view.root, "permission", "per_other")).toBeNull()
    expect(card(view.root, "permission", "per_child")!.querySelector('[data-slot="subagent"]')).not.toBeNull()
    // 陌生会话的 session.get 404 不能连当前会话自己的 pending 列表一起丢掉。
    expect(view.root.querySelector('[data-slot="controls-error"]')).toBeNull()

    feed.push(askedEvent(permission("per_child_live", "ses_child")))
    await waitFor(() => !!card(view.root, "permission", "per_child_live"), "live child ask")
    expect(card(view.root, "permission", "per_child_live")!.querySelector('[data-slot="subagent"]')).not.toBeNull()

    feed.push(askedEvent(permission("per_other_live", "ses_other")))
    await tick(60)
    expect(card(view.root, "permission", "per_other_live")).toBeNull()
  } finally {
    view.dispose()
  }
})

test("reports running changes only from the shared session status and never after unmount", async () => {
  const feed = createFeed()
  const harness = createClient({ status: { [sessionID]: { type: "busy", since: 1 } } })
  const changes: boolean[] = []
  const view = mount(harness.client, feed.feed, { onRunningChange: (running) => changes.push(running) })
  try {
    await waitFor(() => changes.length === 1 && changes[0] === true, "initial busy")
    feed.push(statusEvent(sessionID, { type: "retry", attempt: 1, message: "again", next: Date.now() + 1000 }))
    await tick(40)
    // busy → retry 仍然是同一轮运行中，不重复通知。
    expect(changes).toEqual([true])

    feed.push(statusEvent(sessionID, { type: "idle" }))
    await waitFor(() => changes.length === 2 && changes[1] === false, "idle")
    feed.push(statusEvent(sessionID, { type: "busy", since: 2 }))
    await waitFor(() => changes.length === 3 && changes[2] === true, "busy again")

    view.dispose()
    feed.push(statusEvent(sessionID, { type: "idle" }))
    await tick(40)
    expect(changes).toEqual([true, false, true])
  } finally {
    view.dispose()
  }
})

test("does not report a late status snapshot after unmount", async () => {
  const feed = createFeed()
  const harness = createClient()
  const pending = deferred<{ data: Record<string, SessionStatus> }>()
  harness.handlers.status = () => pending.promise
  const changes: boolean[] = []
  const view = mount(harness.client, feed.feed, { onRunningChange: (running) => changes.push(running) })
  await waitFor(() => harness.calls.status.length === 1, "status read")
  view.dispose()

  pending.resolve({ data: { [sessionID]: { type: "busy", since: 1 } } })
  await tick(60)
  expect(changes).toEqual([])
})
