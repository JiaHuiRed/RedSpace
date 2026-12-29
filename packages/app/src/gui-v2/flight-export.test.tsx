import { expect, test } from "bun:test"
import type { FlightRecorderGlobalRow as Row, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { render } from "solid-js/web"
import { identityChanged, onIdentityChanged } from "./account-change"
import { diagnosticPreview, FlightExport } from "./flight-export"

const row: Row = {
  id: "req_PRIVATE", providerID: "provider_PRIVATE", modelID: "/secret/PRIVATE", time: 10,
  sessionID: "session_PRIVATE", workspaceID: "ws_PRIVATE", sub: false, messageID: "msg_PRIVATE",
  outcome: "completed", input: 4, durationMs: 10,
  diagnostics: { version: 1, runtime: "native", firstContentMs: 7, firstOutputMs: 5, generationMs: 6 },
}

test("only allowlisted diagnostics enter loaded ranges even with unexpected nested fields", () => {
  const source = { rows: Array.from({ length: 22 }, () => ({ ...row, credential: "PRIVATE",
    diagnostics: { ...row.diagnostics!, payload: "PRIVATE" } })), source: "steps" as const, partial: false }
  const sample = diagnosticPreview(source, "recent", { text: ["PRIVATE"] })
  expect(sample.count).toBe(20)
  expect(sample.json).not.toContain("PRIVATE")
  expect(JSON.parse(sample.json).partial).toBe(true)
  expect(JSON.parse(sample.json).rows[0]).toMatchObject({ firstContentMs: 7, firstOutputMs: 5, generationMs: 6 })
  expect(JSON.parse(diagnosticPreview(source, "loaded").json).partial).toBe(false)
  expect(diagnosticPreview(source, "selected").count).toBe(0)
})

test("request evidence uses only safe comparisons and explicit in-file links in the same bucket", () => {
  const section = Object.freeze({ change: "unchanged", count: 2, bytes: 100 })
  const diagnostics = {
    version: 1, runtime: "native", attempt: "transport-retry", httpStatus: 200,
    capture: {
      status: "captured", previousRequestID: row.id, system: section, tools: section,
      route: { endpoint: "unchanged", sessionHeaders: "changed", opencodeSession: "different" },
      history: { ...section, bytesDelta: -12 }, parameters: "rewrite", affinity: "unknown",
      serialized: "changed", wire: "unchanged",
    },
  } satisfies Row["diagnostics"]
  const current = { ...row, id: "miss_PRIVATE", diagnostics }
  const capture = diagnostics.capture
  Object.assign(capture.route, { url: "https://PRIVATE", headers: ["PRIVATE"], digest: "PRIVATE" })
  const preview = (previous: Row, source: "requests" | "steps" = "requests") => {
    const { json } = diagnosticPreview({ rows: [current, previous], source, partial: false }, "loaded")
    expect(json).not.toContain("PRIVATE")
    return JSON.parse(json).rows[0]
  }
  expect(preview(row)).toMatchObject({
    previousRow: 2, attempt: "transport-retry", httpStatus: 200, endpoint: "unchanged",
    sessionHeaders: "changed", opencodeSession: "different", parameters: "rewrite",
    affinity: "unknown", historyBytesDelta: -12,
  })
  expect(preview(row, "steps").previousRow).toBeUndefined()
  for (const other of [{ id: "other" }, { sessionID: "other" }, { providerID: "other" }, { modelID: "other" },
    { diagnostics: undefined }]) {
    expect(preview({ ...row, ...other }).previousRow).toBeUndefined()
  }
  expect(preview({ ...row, diagnostics: { version: 1, runtime: "ai-sdk" } }).previousRow).toBeUndefined()
  const selected = diagnosticPreview({ rows: [current, row], selected: current.id, source: "requests", partial: false }, "selected")
  expect(selected.json).not.toContain("previousRow")
  Object.assign(capture.route, { endpoint: "PRIVATE", sessionHeaders: "PRIVATE", opencodeSession: "PRIVATE" })
  Object.assign(current.diagnostics, { attempt: "PRIVATE", httpStatus: "PRIVATE", firstOutputMs: "PRIVATE", generationMs: "PRIVATE" })
  expect(preview(row).endpoint).toBeUndefined()
  expect(preview(row).firstOutputMs).toBeUndefined()
  expect(preview(row).generationMs).toBeUndefined()
})

test("download bytes match the visible preview and text is fetched only after explicit opt-in", async () => {
  const root = document.createElement("div")
  document.body.append(root)
  let saved: Blob | undefined
  const create = URL.createObjectURL
  const click = HTMLAnchorElement.prototype.click
  URL.createObjectURL = (value) => { saved = value as Blob; return "blob:local" }
  HTMLAnchorElement.prototype.click = () => {}
  const calls: unknown[] = []
  const client = { session: { message: async (input: unknown) => {
    calls.push(input)
    const ids = { sessionID: row.sessionID, messageID: row.messageID }
    return { data: { info: { id: row.messageID, sessionID: row.sessionID }, parts: [
      { ...ids, type: "text", text: "我选了正文" }, { ...ids, type: "text", synthetic: true, text: "PRIVATE" },
      { ...ids, type: "file", mime: "image/png", url: "PRIVATE" },
    ] } }
  } } } as unknown as OpencodeClient
  const dispose = render(() => <FlightExport directory="/work" client={client}
    read={() => ({ rows: [row], selected: row.id, source: "requests", partial: true })} />, root)
  try {
    root.querySelector("button")!.click()
    expect(root.querySelector("pre")!.textContent).not.toContain("PRIVATE")
    expect(calls).toEqual([])
    const input = root.querySelector("input")!
    input.checked = true
    input.dispatchEvent(new Event("change", { bubbles: true }))
    await Promise.resolve()
    await Promise.resolve()
    expect(calls[0]).toMatchObject({ directory: "/work", workspace: row.workspaceID, attachments: "reference" })
    const preview = root.querySelector("pre")!.textContent!
    expect(preview).toContain("我选了正文")
    expect(preview).not.toContain("PRIVATE")
    root.querySelector<HTMLButtonElement>('[data-action="download-diagnostics"]')!.click()
    expect(await saved!.text()).toBe(preview)
    expect(saved!.size).toBe(new TextEncoder().encode(preview).length)
    identityChanged()
    expect(root.querySelector("pre")).toBeNull()
  } finally {
    dispose()
    root.remove()
    URL.createObjectURL = create
    HTMLAnchorElement.prototype.click = click
  }
})

test("one identity broadcast clears both readers and local invalidation survives denied storage", () => {
  const original = Object.getOwnPropertyDescriptor(window, "BroadcastChannel")
  let closed = 0
  let sender: { onmessage?: (message: { data: string }) => void } | undefined
  const posted: string[] = []
  let voice = 0, preview = 0
  const cleanup: (() => void)[] = []
  const install = (value: unknown) => Object.defineProperty(window, "BroadcastChannel", { configurable: true, value })
  try {
    install(class {
      onmessage?: (message: { data: string }) => void
      constructor() { sender = this }
      postMessage(value: string) { posted.push(value) }
      close() { closed++ }
    })
    cleanup.push(onIdentityChanged(() => voice++), onIdentityChanged(() => preview++))
    sender!.onmessage!({ data: "other" })
    expect([voice, preview]).toEqual([0, 0])
    sender!.onmessage!({ data: "changed" })
    expect([voice, preview]).toEqual([1, 1])
    expect(posted).toEqual([])
    identityChanged()
    expect(posted).toEqual(["changed"])
    expect([voice, preview]).toEqual([2, 2])
    cleanup.pop()!()
    expect(closed).toBe(0)
    cleanup.pop()!()
    expect(closed).toBe(1)
    install(class { constructor() { throw new Error("not allowed") } })
    cleanup.push(onIdentityChanged(() => preview++))
    identityChanged()
    expect([voice, preview]).toEqual([2, 3])
  } finally {
    for (const detach of cleanup) detach()
    if (original) Object.defineProperty(window, "BroadcastChannel", original)
    else Reflect.deleteProperty(window, "BroadcastChannel")
  }
})
