import { expect, test, vi, afterEach } from "bun:test"
import { createSignal, Show } from "solid-js"
import { render } from "solid-js/web"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { GlobalBackgroundPane } from "./global-background-pane"
import { WorkspaceInspector, type BackgroundView } from "./workspace-inspector"
import { SessionBackground } from "./session-background"

const job = {
  id: "job_1",
  type: "shell",
  title: "跑测试",
  status: "running" as const,
  startedAt: Date.now() - 5000,
  sessionID: "ses_1",
}
const terminal = { id: "pty_1", title: "dev server", cwd: "D:/proj", status: "running" as const, pid: 42 }

function paneClient() {
  const reads: unknown[] = []
  const calls: Array<[string, unknown]> = []
  const client = {
    background: {
      list: async (input: unknown) => {
        reads.push(input)
        return { data: [job, { ...job, id: "job_2", status: "completed", completedAt: Date.now() }] }
      },
      cancel: async (input: unknown) => {
        calls.push(["cancel", input])
        return { data: { cancelled: [job.id] } }
      },
      result: async (input: { jobID: string }) => {
        calls.push(["result", input])
        return { data: { id: input.jobID, found: true, output: "all green", truncated: false } }
      },
    },
    pty: {
      list: async (input: unknown) => {
        reads.push(input)
        return { data: [terminal] }
      },
      remove: async (input: unknown) => {
        calls.push(["remove", input])
        return { data: true }
      },
    },
    session: {
      get: async (input: unknown) => {
        calls.push(["session", input])
        return { data: { directory: "D:/proj", projectID: "project", id: job.sessionID } }
      },
    },
  } as unknown as OpencodeClient
  return { client, calls, reads }
}

async function tick() {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

test("列出跨会话任务与终端", async () => {
  const { client } = paneClient()
  const host = document.createElement("div")
  document.body.append(host)
  const dispose = render(() => <GlobalBackgroundPane directory="D:/proj" client={client} />, host)
  await tick()
  await tick()
  expect(host.textContent).toContain("跑测试")
  expect(host.textContent).toContain("dev server")
  dispose()
  host.remove()
})

test("终止任务与终端", async () => {
  const { client, calls } = paneClient()
  const host = document.createElement("div")
  document.body.append(host)
  const dispose = render(() => <GlobalBackgroundPane directory="D:/proj" client={client} />, host)
  await tick()
  await tick()
  ;(host.querySelector('[data-action="background-stop-job"]') as HTMLButtonElement).click()
  await tick()
  expect(calls.some(([name, input]) => name === "cancel" && (input as { jobID: string }).jobID === "job_1")).toBe(true)
  ;(host.querySelector('[data-action="background-stop-terminal"]') as HTMLButtonElement).click()
  await tick()
  expect(calls.some(([name]) => name === "remove")).toBe(true)
  dispose()
  host.remove()
})

test("查看结果与跳回会话", async () => {
  const { client } = paneClient()
  const seen: Array<[string, string]> = []
  const host = document.createElement("div")
  document.body.append(host)
  const dispose = render(
    () => <GlobalBackgroundPane directory="D:/proj" client={client} onOpenSession={(session) => seen.push([session.directory, session.id])} />,
    host,
  )
  await tick()
  await tick()
  ;(host.querySelector('[data-action="background-result"]') as HTMLButtonElement).click()
  await tick()
  expect(host.textContent).toContain("all green")
  ;(host.querySelector('[data-action="background-open-session"]') as HTMLButtonElement).click()
  await tick()
  expect(seen).toEqual([["D:/proj", "ses_1"]])
  dispose()
  host.remove()
})

let cleanup: (() => void) | undefined
afterEach(() => {
  cleanup?.()
  cleanup = undefined
  vi.useRealTimers()
})

async function advance(ms = 0) {
  vi.advanceTimersByTime(ms)
  for (let n = 0; n < 12; n++) await Promise.resolve()
}

function mount(client: OpencodeClient, initial = "D:/A") {
  vi.useFakeTimers()
  const [directory, change] = createSignal(initial)
  const opened: string[] = []
  const host = document.createElement("div")
  document.body.append(host)
  const dispose = render(() => <GlobalBackgroundPane directory={directory()} client={client}
    onOpenSession={(session) => opened.push(session.id)} />, host)
  cleanup = () => { dispose(); host.remove() }
  const button = (action: string) => host.querySelector<HTMLButtonElement>(`[data-action="background-${action}"]`)!
  return { host, change, opened, button }
}

test("scoped background never queries the launch directory or acts without a selected source", async () => {
  const { client, calls, reads } = paneClient()
  const view = mount(client, "")
  await advance(6000)
  expect(reads).toHaveLength(0)
  expect(view.button("stop-job")).toBeNull()
  view.change("D:/A-side")
  await advance()
  expect(reads).toEqual([{ directory: "D:/A-side" }, { directory: "D:/A-side" }])
  for (const action of ["stop-job", "stop-terminal", "result", "open-session"]) {
    view.button(action).click()
    await advance()
  }
  expect(calls).toEqual([
    ["cancel", { directory: "D:/A-side", jobID: job.id }],
    ["remove", { directory: "D:/A-side", ptyID: terminal.id }],
    ["result", { directory: "D:/A-side", jobID: "job_2" }],
    ["session", { directory: "D:/A-side", sessionID: "ses_1" }],
  ])
  expect(view.opened).toEqual([]) // session.get returned another directory
})

test("scoped background rejects a late A list after switching to B with the same job ID", async () => {
  const { client } = paneClient()
  let release!: () => void
  let n = 0
  client.background.list = (async () => {
    if (++n === 1) {
      await new Promise<void>((done) => release = done)
      return { data: [{ ...job, title: "old-A" }] }
    }
    return { data: [{ ...job, title: "new-B", status: "completed" }] }
  }) as unknown as typeof client.background.list
  const view = mount(client)
  await advance()
  view.change("D:/B")
  await advance(2000)
  release()
  await advance()
  expect(view.host.textContent).toContain("new-B")
  expect(view.host.textContent).not.toContain("old-A")
  expect(view.button("stop-job")).toBeNull()
})

test("scoped background cancels a pending poll on stop and never rolls a completed job back", async () => {
  const { client } = paneClient()
  let n = 0
  let release!: () => void
  client.background.list = (async () => {
    const read = ++n
    if (read === 2) await new Promise<void>((done) => release = done)
    return { data: [{ ...job, status: read > 2 ? "completed" : "running" }] }
  }) as unknown as typeof client.background.list
  const view = mount(client)
  await advance()
  await advance(2000)
  await advance(6000)
  const pendingReads = n
  view.button("stop-job")?.click()
  await advance()
  release()
  await advance()
  expect(view.host.querySelector('[data-status="completed"]')).not.toBeNull()
  expect(view.button("stop-job")).toBeNull()
  expect(pendingReads).toBe(2)
  expect(n).toBe(3)
})

test("scoped background keeps independent list failures visible and stale stop controls disabled", async () => {
  const { client } = paneClient()
  let n = 0
  client.pty.list = (async () => {
    if (n++ === 0) throw new Error("offline")
    return { data: [terminal] }
  }) as unknown as typeof client.pty.list
  const view = mount(client)
  expect(view.host.textContent).not.toContain("没有后台任务或终端")
  await advance()
  expect(view.host.textContent).toContain(job.title)
  expect(view.host.querySelector('[role="status"]')).not.toBeNull()
  client.background.list = (async () => ({ data: "<html>" })) as unknown as typeof client.background.list
  await advance(2000)
  expect(view.host.textContent).toContain(terminal.title)
  expect(view.host.textContent).toContain(job.title)
  expect(view.button("stop-job").disabled).toBe(true)
  expect(view.button("stop-terminal").disabled).toBe(false)
})

test("scoped background pauses hidden polls and refreshes on return", async () => {
  const { client } = paneClient()
  let n = 0
  client.background.list = (async () => { n++; return { data: [] } }) as unknown as typeof client.background.list
  const hidden = Object.getOwnPropertyDescriptor(document, "hidden")
  const visible = (show: boolean) => {
    Object.defineProperty(document, "hidden", { value: !show, configurable: true })
    document.dispatchEvent(new Event("visibilitychange"))
  }
  try {
    visible(true)
    mount(client)
    await advance()
    visible(false)
    for (let i = 0; i < 30; i++) await advance(2000)
    const during = n
    visible(true)
    await advance()
    expect({ during, after: n }).toEqual({ during: 1, after: 2 })
  } finally {
    if (hidden) Object.defineProperty(document, "hidden", hidden)
    else Reflect.deleteProperty(document, "hidden")
  }
})

test("scoped background shows a missing result and keeps unconfirmed terminal removal visible", async () => {
  const { client } = paneClient()
  client.background.result = (async () => ({ data: { id: "job_2", found: false } })) as unknown as typeof client.background.result
  client.pty.remove = (async () => ({ data: false })) as unknown as typeof client.pty.remove
  const view = mount(client)
  await advance()
  view.button("result").click()
  await advance()
  expect(view.host.querySelector("pre")?.textContent).toMatch(/已回收|no longer available|取得できません/i)
  view.button("stop-terminal").click()
  await advance()
  await advance(2000)
  expect(view.host.querySelector('[role="alert"]')).not.toBeNull()
})

test("the session badge shares the side pane poll only for its own client and directory", async () => {
  vi.useFakeTimers()
  const { client, reads } = paneClient()
  const other = paneClient()
  const [dir, move] = createSignal("D:\\A")
  const [pane, show] = createSignal(true)
  const [sdk, change] = createSignal(client)
  const host = document.createElement("div")
  document.body.append(host)
  const dispose = render(() => (
    <WorkspaceInspector.Provider value={{ backgroundJobs: createSignal<BackgroundView>(), html() {}, child() {} }}>
      <SessionBackground client={client} directory="D:/A" sessionID={job.sessionID} busy />
      <Show when={pane()}><GlobalBackgroundPane client={sdk()} directory={dir()} /></Show>
    </WorkspaceInspector.Provider>
  ), host)
  cleanup = () => { dispose(); host.remove() }
  await advance()
  expect(host.querySelector(".reader-background-count")?.textContent).toBe("1")
  reads.length = 0
  await advance(2000)
  expect(reads).toHaveLength(2) // one shared job list and one terminal list
  move("D:/B")
  await advance()
  reads.length = 0
  await advance(2000)
  expect(reads).toHaveLength(3)
  change(other.client)
  move("D:/A")
  await advance()
  reads.length = other.reads.length = 0
  await advance(2000)
  expect([reads.length, other.reads.length]).toEqual([1, 2])
  change(client)
  await advance()
  show(false)
  await advance()
  reads.length = 0
  await advance(2000)
  expect(reads).toEqual([{ directory: "D:/A" }])
})

test("a busy session alone stops reading while hidden and immediately reconciles on return", async () => {
  vi.useFakeTimers()
  const { client, reads } = paneClient()
  const descriptor = Object.getOwnPropertyDescriptor(document, "hidden")
  const visibility = (hidden: boolean) => {
    Object.defineProperty(document, "hidden", { value: hidden, configurable: true })
    document.dispatchEvent(new Event("visibilitychange"))
  }
  const host = document.createElement("div")
  document.body.append(host)
  const dispose = render(() => <SessionBackground client={client} directory="D:/A" sessionID={job.sessionID} busy />, host)
  cleanup = () => {
    dispose()
    host.remove()
    if (descriptor) Object.defineProperty(document, "hidden", descriptor)
    else Reflect.deleteProperty(document, "hidden")
  }
  await advance()
  reads.length = 0
  visibility(true)
  await advance(60_000)
  expect(reads).toHaveLength(0)
  visibility(false)
  await advance()
  expect(reads).toHaveLength(1)
})
