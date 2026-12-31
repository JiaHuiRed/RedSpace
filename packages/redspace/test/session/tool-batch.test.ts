import { expect, spyOn, test } from "bun:test"
import { Config } from "@/config/config"
import { ConfigParse } from "@/config/parse"
import { NestedReceipts } from "@/session/nested-receipts"
import { declareTool, ToolBatch } from "@/session/tool-batch"
import { ToolClock } from "@/session/step-timing"

test("tool occupancy counts overlapping calls once, and excludes gaps between batches", () => {
  const clock = new ToolClock()
  const now = spyOn(performance, "now").mockReturnValue(0)
  try {
    expect(clock.ms).toBe(0)
    const first = clock.enter()
    now.mockReturnValue(125)
    const second = clock.enter()
    now.mockReturnValue(200)
    first()
    expect(clock.ms).toBeUndefined()
    now.mockReturnValue(500)
    second()
    now.mockReturnValue(1500)
    const last = clock.enter()
    now.mockReturnValue(1550)
    last()
    expect(clock.ms).toBe(550)
  } finally {
    now.mockRestore()
  }
})

test("a cancelled program preserves completed, denied and never-dispatched children separately", () => {
  const group = new NestedReceipts()
  const [a, b, c, d] = ["read", "edit", "write", "bash"].map((name, i) => group.plan("p", "p:rc" + i, name))
  a.dispatch(true)
  b.dispatch(false, () => ({ writeChecked: true, denied: false }))
  b.settle()
  a.settle()
  c.dispatch(false)
  c.settle({ blocked: true })
  d.rejected(true)
  expect(group.metadata("run_code", "p")).toEqual({ nestedCalls: { parent: "p", children: [
    { callID: "p:rc0", tool: "read", started: true, state: "completed", effect: "read" },
    { callID: "p:rc1", tool: "edit", started: true, state: "completed", effect: "write-checked" },
    { callID: "p:rc2", tool: "write", started: true, state: "blocked", effect: "none" },
    { callID: "p:rc3", tool: "bash", started: false, state: "not-started", effect: "none" },
  ] } })
  expect(group.hint("run_code", "p")).toContain("#1 read completed, #2 edit completed, #3 write blocked, #4 bash not-started")
  const child = group.plan("other", "child", "private arg text")
  child.dispatch(false)
  expect(group.hint("run_code", "other")).toContain("#1 external unknown")
  const saved = group.metadata("run_code", "other")
  child.settle()
  expect(saved.nestedCalls?.children[0]).toMatchObject({ tool: "external", state: "unknown", effect: "unverified" })
  expect(group.metadata("bash", "p")).toEqual({})
})


test("parallel_tool_limit is opt-in, integral and bounded", () => {
  const parse = (value?: unknown) =>
    ConfigParse.schema(
      Config.Info,
      {
        experimental: value === undefined ? {} : { parallel_tool_limit: value },
      },
      "test",
    ).experimental?.parallel_tool_limit
  expect(parse()).toBeUndefined()
  expect(parse("auto")).toBe("auto")
  for (const value of [1, 4, 10]) expect(parse(value)).toBe(value)
  for (const value of [0, 11, 2.5, "4"]) expect(() => parse(value)).toThrow()
})

test("inverted callbacks, reused IDs and an exclusive same-name plugin preserve dispatch order", async () => {
  const batch = new ToolBatch(4)
  const read = () => {}
  const plugin = function read() {}
  batch.bind(read, true)
  batch.bind(plugin, false)
  const signal = new AbortController().signal
  const started: number[] = []
  const finished: number[] = []
  const calls = [read, read, plugin, read].map((execute, i) => {
    const args = { i }
    declareTool(execute, "reused", args, signal)
    return () =>
      batch.run(execute, { toolCallId: "reused" }, args, async () => {
        started.push(i)
        if (i === 2) expect(finished).toHaveLength(2)
        if (i === 3) expect(finished[2]).toBe(2)
        await Promise.resolve()
        finished.push(i)
        if (i === 1) throw new Error("read failed")
        return i
      })
  })
  const results = await Promise.allSettled(calls.reverse().map((start) => start()))
  expect(started).toEqual([0, 1, 2, 3])
  expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled", "rejected", "fulfilled"])
  batch.finish()
})

test("the same reader can parallelize local files but holds a barrier across an upload", async () => {
  const batch = new ToolBatch(4)
  const read = {}
  const signal = new AbortController().signal
  batch.bind(read, (args) => args !== "cloud")
  const events: string[] = []
  const requests = ["first", "second", "cloud", "last"].map((file) => {
    declareTool(read, file, file, signal)
    return batch.run(read, { toolCallId: file }, file, async () => {
      events.push(file)
      await Promise.resolve()
      events.push(`done:${file}`)
    })
  })
  await Promise.all(requests)
  expect(events).toEqual(["first", "second", "done:first", "done:second", "cloud", "done:cloud", "last", "done:last"])
  batch.finish()
})

test("failed or unconfirmed receipts cannot contribute saved time", async () => {
  const batch = new ToolBatch(2)
  const tool = {}
  batch.bind(tool, false)
  const signal = new AbortController().signal
  for (const metadata of [
    { timedOut: true },
    { isError: true },
    { exit: null },
    { computer: { outcome: "unchanged" } },
  ]) {
    const args = {}
    declareTool(tool, "one", args, signal)
    const result = await batch.run(tool, { toolCallId: "one" }, args, async () => ({ metadata }))
    expect(result.metadata).not.toHaveProperty("redspaceBatch")
  }
  batch.finish()
})

test("an unmatched head fails closed without crossing a possible write", async () => {
  const batch = new ToolBatch(4, 10)
  const read = () => {}
  const signal = new AbortController().signal
  batch.bind(read, true)
  declareTool(read, "a", 1, signal)
  declareTool(read, "b", 2, signal)
  let ran = false
  await expect(batch.run(read, { toolCallId: "b" }, 2, async () => (ran = true))).rejects.toThrow("order")
  await expect(batch.run(read, { toolCallId: "a" }, 1, async () => (ran = true))).rejects.toThrow("order")
  expect(ran).toBe(false)
  batch.finish()
})

test("unrecognized inputs cannot claim a slot with only a provider ID", async () => {
  const batch = new ToolBatch(4)
  const read = () => {}
  batch.bind(read, true)
  declareTool(read, "a", {}, new AbortController().signal)
  await expect(batch.run(read, { toolCallId: "a" }, {}, async () => true)).rejects.toThrow("Unmatched")
  expect(batch.dispatched).toBe(false)
  batch.finish()
})

test("stopping a full queue interrupts active reads, leaves queued work unstarted and isolates other sessions", async () => {
  const batch = new ToolBatch(4)
  const read = () => {}
  batch.bind(read, true)
  const controller = new AbortController()
  const full = Promise.withResolvers<void>()
  const active: number[] = []
  const stopped: number[] = []
  const calls = Array.from({ length: 5 }, (_, i) => {
    declareTool(read, String(i), i, controller.signal)
    return batch.run(read, { toolCallId: String(i) }, i, async (signal) => {
      active.push(i)
      if (active.length === 4) full.resolve()
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => {
          stopped.push(i)
          resolve()
        }),
      )
      signal.throwIfAborted()
    })
  })
  await full.promise
  controller.abort()
  expect((await Promise.allSettled(calls)).every((r) => r.status === "rejected")).toBe(true)
  expect(active).toEqual([0, 1, 2, 3])
  expect(stopped).toEqual(active)
  expect(batch.notStarted("4")).toBe(true)
  expect(batch.notStarted("1")).toBe(false)
  const other = new ToolBatch(1)
  other.declare(read, "4", 4, new AbortController().signal)
  expect(await other.run(read, { toolCallId: "4" }, 4, async () => "ok")).toBe("ok")
  other.finish()
  batch.finish()
})

test("one slot serializes reads even when queued synchronously", async () => {
  const batch = new ToolBatch(1)
  const read = () => {}
  const signal = new AbortController().signal
  batch.bind(read, true)
  let active = 0
  await Promise.all(
    [1, 2, 3].map((i) => {
      declareTool(read, String(i), i, signal)
      return batch.run(read, { toolCallId: String(i) }, i, async () => {
        expect(++active).toBe(1)
        await Promise.resolve()
        active--
      })
    }),
  )
  batch.finish()
})
