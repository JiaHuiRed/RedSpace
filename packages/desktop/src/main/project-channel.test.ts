import { expect, test } from "bun:test"
import type { PageCall, PageReply, PageRequest } from "@redcode-ai/core/project-browser"
import { projectChannel, projectReceiver } from "./project-channel"

const request: PageRequest = { directory: "/demo", sessionID: "ses_demo", run: "run", steps: [{ action: "observe" }] }
test("a timeout cancels the matching batch only and discards its late answer", async () => {
  const sent: PageCall[] = []
  const channel = projectChannel((m) => sent.push(m), 35)
  await expect(channel.driver(request)).rejects.toThrow("timed out")
  expect(sent.map((m) => m.type)).toEqual(["project-page", "project-cancel"])
  expect(sent[0].id).toBe(sent[1].id)
  const next = channel.driver(request)
  channel.receive({ type: "project-result", id: sent[0].id, error: "late" })
  channel.receive({ type: "project-result", id: sent[2].id })
  expect(await next).toBeUndefined()
})
test("sidecar shutdown and tool cancellation revoke in-flight work without sending orphan replies", async () => {
  const signals: AbortSignal[] = []
  const sent: PageReply[] = []
  const lifetime = new AbortController()
  const receive = projectReceiver(
    async (_request, signal) => {
      signals.push(signal!)
      await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }))
      return { content: [] }
    },
    lifetime.signal,
    (m) => sent.push(m),
  )
  receive({ type: "project-page", id: 1, request })
  receive({ type: "project-page", id: 2, request })
  receive({ type: "project-cancel", id: 2 })
  expect(signals.map((s) => s.aborted)).toEqual([false, true])
  lifetime.abort()
  await Promise.resolve()
  await Promise.resolve()
  expect(signals[0].aborted).toBe(true)
  expect(sent).toHaveLength(0)
})
