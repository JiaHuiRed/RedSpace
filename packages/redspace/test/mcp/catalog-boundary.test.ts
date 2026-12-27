import { expect, test } from "bun:test"
import { Writable } from "node:stream"
import { remoteCatalog } from "../../src/mcp/catalog"
import { writeFrame } from "../../src/mcp/stdio"

test("anonymous catalogs cannot alias across origins, workspaces or raw names", () => {
  const cfg = { type: "remote", url: "https://one.invalid/tools", oauth: false } as const
  const source = remoteCatalog("docs.a", cfg, "/a")
  expect(source?.file).toBeTruthy()
  expect(source?.file).not.toContain("one.invalid")
  expect(source).not.toEqual(remoteCatalog("docs_a", cfg, "/a"))
  expect(source).not.toEqual(remoteCatalog("docs.a", cfg, "/b"))
  expect(source).not.toEqual(remoteCatalog("docs.a", { ...cfg, url: "https://two.invalid/tools" }, "/a"))
  expect(remoteCatalog("docs.a", { ...cfg, oauth: undefined }, "/a")).toBeUndefined()
  expect(remoteCatalog("docs.a", { ...cfg, headers: { Authorization: "test" } }, "/a")).toBeUndefined()
  expect(remoteCatalog("docs.a", { ...cfg, url: cfg.url + "?credential=fixture" }, "/a")).toBeUndefined()
})

for (const action of ["drain", "close", "abort", "error"]) {
  test("backpressure cleans up on " + action, async () => {
    const signal = new AbortController()
    let complete!: () => void
    const input = new Writable({ highWaterMark: 1, write(_data, _encoding, done) { complete = done } })
    const sent = writeFrame(input, "request", signal.signal)
    expect(input.listenerCount("drain")).toBe(1)
    if (action === "drain") {
      complete()
      await sent
    } else {
      if (action === "abort") signal.abort()
      if (action === "error") input.destroy(new Error("test error"))
      if (action === "close") input.destroy()
      await expect(sent).rejects.toThrow()
      signal.abort()
    }
    for (const name of ["drain", "error", "close", "finish"]) expect(input.listenerCount(name)).toBe(0)
    input.destroy()
  })
}

test("a blocked pipe gates its own frames and abort drops queued writes", async () => {
  const signal = new AbortController()
  const frames: string[] = []
  const input = new Writable({ highWaterMark: 1, write(data) { frames.push(String(data)) } })
  const other = new Writable({ write(data, _, done) { frames.push(String(data)); done() } })
  const both = Promise.allSettled(["A", "B"].map((s) => writeFrame(input, s, signal.signal)))
  await writeFrame(other, "C", signal.signal)
  expect(frames).toEqual(["A", "C"])
  expect(input.writableLength).toBe(1)
  expect(input.listenerCount("drain")).toBe(1)
  signal.abort()
  expect((await both).map((x) => x.status)).toEqual(["rejected", "rejected"])
  expect(input.listenerCount("drain")).toBe(0)
  input.destroy()
  other.destroy()
})
