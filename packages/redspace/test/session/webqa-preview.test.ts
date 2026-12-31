import { expect, test } from "bun:test"
import { fitToolResult } from "../../src/session/image-tokens"
import { accept, beginObservation, createProjectNotice, current, delivered, installProjectPage, PREFIX, read, withPreview } from "../../src/session/webqa-preview"

const owner = { directory: "/project", sessionID: "a", run: "r", call: "c" }
const reply = (text: string) => ({ content: [{ type: "text", text }] })

test("desktop hints are bounded, current, and cannot dispatch actions or reveal the owner", () => {
  let state: "manual" | "shared" | "multiple" | undefined
  const noticeFor = createProjectNotice()
  const remove = installProjectPage(async () => { throw Error("unexpected page action") }, () => state)
  try {
    expect(noticeFor(owner, "a")).toBeUndefined()
    for (const [value, text] of [["shared", "已共享"], ["manual", "允许 WebQA"], ["multiple", "多个窗口"]] as const) {
      state = value
      const notice = noticeFor(owner, "a")!
      expect(notice).toContain(text)
      if (value === "shared") expect(notice).not.toContain("observe")
      expect(notice).not.toContain(owner.directory)
      expect(Buffer.byteLength(notice)).toBeLessThanOrEqual(256)
      expect(noticeFor(owner, "a")).toBe(value === "shared" ? undefined : notice)
    }
    state = "shared"
    expect(noticeFor(owner, "a")).toContain("已共享")
    expect(noticeFor(owner, "b")).toContain("已共享")
    expect(noticeFor(undefined, "b")).toBeUndefined()
    expect(noticeFor(owner, "b")).toContain("已共享")
  } finally {
    remove()
  }
  expect(noticeFor(owner, "c")).toBeUndefined()
})

test("WebQA scopes are anonymous, session-bound and renewed after output fitting drops text", () => {
  const first = beginObservation(owner)
  const result = reply("snapshot")
  first.received(result)
  delivered(result, "snapshot")
  expect(first.token).not.toContain(owner.directory)
  expect(beginObservation({ ...owner, sessionID: "b" }).token).not.toBe(first.token)
  const second = beginObservation({ ...owner, call: "next" })
  expect(second.token).toBe(first.token)
  const text = "button ".repeat(12_000)
  const large = reply(text)
  second.received(large)
  const fitted = fitToolResult({ text }, { providerID: "test" })
  expect(fitted.truncated).toBe(true)
  delivered(large, fitted.text)
  expect(beginObservation(owner).token).not.toBe(first.token)
})

test("an overlapping call cannot acknowledge a newer WebQA result", () => {
  const early = beginObservation(owner)
  const late = beginObservation(owner)
  const result = reply("older")
  early.received(result)
  delivered(result, "older")
  expect(late.token).not.toBe(early.token)
  expect(beginObservation(owner).token).not.toBe(late.token)
})

test("reused call IDs cannot clear or close a newer preview, even on late progress", async () => {
  const earlier = { ...owner, run: "earlier" }
  const newer = { ...owner, run: "newer" }
  const release = Promise.withResolvers<void>()
  const first = withPreview(earlier, async () => {
    accept(current()!, PREFIX + "start")
    await release.promise
    accept(current()!, PREFIX + "clear")
  })
  await withPreview(newer, async () => {
    accept(current()!, PREFIX + "start")
    accept(current()!, PREFIX + "/9j/AAAA")
    release.resolve()
    await first
    accept(earlier, PREFIX + "start")
    expect(read(owner.directory, owner.sessionID)).toMatchObject({ run: "newer", active: true, jpeg: "/9j/AAAA" })
  })
  expect(read(owner.directory, owner.sessionID)?.active).toBe(false)
})
