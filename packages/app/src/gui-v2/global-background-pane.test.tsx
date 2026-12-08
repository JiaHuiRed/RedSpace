import { expect, test } from "bun:test"
import { render } from "solid-js/web"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { GlobalBackgroundPane } from "./global-background-pane"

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
  const calls: Array<[string, unknown]> = []
  const client = {
    background: {
      list: async () => ({ data: [job, { ...job, id: "job_2", status: "completed", completedAt: Date.now() }] }),
      cancel: async (input: unknown) => {
        calls.push(["cancel", input])
        return { data: true }
      },
      result: async (input: { jobID: string }) => {
        calls.push(["result", input])
        return { data: { output: "all green", truncated: false } }
      },
    },
    pty: {
      list: async () => ({ data: [terminal] }),
      remove: async (input: unknown) => {
        calls.push(["remove", input])
        return { data: true }
      },
    },
    session: {
      get: async (input: unknown) => {
        calls.push(["session", input])
        return { data: { directory: "D:/proj" } }
      },
    },
  } as unknown as OpencodeClient
  return { client, calls }
}

async function tick() {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

test("列出跨会话任务与终端", async () => {
  const { client } = paneClient()
  const host = document.createElement("div")
  document.body.append(host)
  const dispose = render(() => <GlobalBackgroundPane client={client} />, host)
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
  const dispose = render(() => <GlobalBackgroundPane client={client} />, host)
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
    () => <GlobalBackgroundPane client={client} onOpenSession={(directory, sessionID) => seen.push([directory, sessionID])} />,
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
