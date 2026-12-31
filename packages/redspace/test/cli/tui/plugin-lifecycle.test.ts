import { expect, spyOn, test } from "bun:test"
import path from "path"
import { withTimeout } from "@/util/timeout"
import { tmpdir } from "../../fixture/fixture"
import { writePlugin } from "../../fixture/plugin"
import { createTuiPluginApi, startTuiPlugins } from "../../fixture/tui-plugin"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"

const { TuiPluginRuntime } = await import("../../../src/cli/cmd/tui/plugin/runtime")

test("runs onDispose callbacks with aborted signal and is idempotent", async () => {
  await using tmp = await tmpdir()
  const marker = path.join(tmp.path, "disposed")
  const spec = await writePlugin(
    tmp.path,
    "lifecycle.ts",
    `
    import { appendFile } from "node:fs/promises"
    export default {
      id: "demo.lifecycle",
      tui: async (api, { marker }) => {
        api.event.on("event.test", () => {})
        api.route.register([{ name: "lifecycle.route", render: () => null }])
        api.lifecycle.onDispose(() => appendFile(marker, "custom\\n"))
        api.lifecycle.onDispose(() => appendFile(marker, "aborted:" + api.lifecycle.signal.aborted + "\\n"))
      }
    }
  `,
  )
  await using runtime = await startTuiPlugins(tmp.path, [[spec, { marker }]])
  await TuiPluginRuntime.dispose()
  const log = await Bun.file(marker).text()
  expect(log.trim().split("\n").sort()).toEqual(["aborted:true", "custom"])
  await TuiPluginRuntime.dispose()
  expect(await Bun.file(marker).text()).toBe(log)
})

test("rolls back failed plugin and continues loading next", async () => {
  await using tmp = await tmpdir()
  const bad = await writePlugin(
    tmp.path,
    "bad.ts",
    `export default {
    id: "demo.bad",
    tui: async (api, { marker }) => {
      api.route.register([{ name: "bad.route", render: () => null }])
      api.lifecycle.onDispose(async () => { await Bun.write(marker, "cleaned") })
      throw new Error("bad plugin")
    }
  }`,
  )
  const good = await writePlugin(
    tmp.path,
    "good.ts",
    `export default {
    id: "demo.good", tui: async (_api, { marker }) => { await Bun.write(marker, "called") }
  }`,
  )
  const rollback = path.join(tmp.path, "rollback")
  const loaded = path.join(tmp.path, "loaded")
  await using runtime = await startTuiPlugins(tmp.path, [
    [bad, { marker: rollback }],
    [good, { marker: loaded }],
  ])
  expect(await Bun.file(rollback).text()).toBe("cleaned")
  expect(await Bun.file(loaded).text()).toBe("called")
})

test("assigns sequential slot ids scoped to plugin", async () => {
  await using tmp = await tmpdir()
  const marker = path.join(tmp.path, "slots")
  const spec = await writePlugin(
    tmp.path,
    "slot.ts",
    `export default {
    id: "demo.slot",
    tui: async (api, { marker }) => {
      const setup = []
      const one = api.slots.register({ id: 1, setup() { setup.push("one") }, slots: { home_logo() { return null } } })
      const two = api.slots.register({ id: 2, setup() { setup.push("two") }, slots: { home_bottom() { return null } } })
      await Bun.write(marker, JSON.stringify({ setup, one, two }))
    }
  }`,
  )
  using error = spyOn(console, "error").mockImplementation(() => {})
  await using runtime = await startTuiPlugins(tmp.path, [[spec, { marker }]])
  expect(await Bun.file(marker).json()).toEqual({ setup: ["one", "two"], one: "demo.slot", two: "demo.slot:1" })
  expect(error.mock.calls.some(([msg]) => String(msg).includes("failed to initialize tui plugin"))).toBe(false)
})

test("times out hanging plugin cleanup on dispose", async () => {
  await using tmp = await tmpdir()
  const spec = await writePlugin(
    tmp.path,
    "timeout.ts",
    `export default {
    id: "demo.timeout", tui: async (api) => { api.lifecycle.onDispose(() => new Promise(() => {})) }
  }`,
  )
  using error = spyOn(console, "error").mockImplementation(() => {})
  await using runtime = await startTuiPlugins(tmp.path, [spec], { disposeTimeoutMs: 25 })
  await withTimeout(TuiPluginRuntime.dispose(), 500)
  expect(error.mock.calls.some(([msg]) => String(msg).includes("timed out cleaning up tui plugin"))).toBe(true)
})

test("requires dispose before init for another directory", async () => {
  await using first = await tmpdir()
  await using second = await tmpdir()
  await using runtime = await startTuiPlugins(first.path, [])
  const openSecond = () =>
    TuiPluginRuntime.init({ api: createTuiPluginApi(), config: runtime.config, directory: second.path })
  await expect(openSecond()).rejects.toThrow("different working directory")
  await TuiPluginRuntime.dispose()
  await openSecond()
})

test("waits for the pending dispose before loading another directory", async () => {
  await using first = await tmpdir()
  await using second = await tmpdir()
  const marker = path.join(first.path, "released")
  const spec = await writePlugin(
    first.path,
    "slow.ts",
    `export default {
    id: "demo.slow",
    tui: async (api, { marker }) => {
      api.lifecycle.onDispose(async () => {
        await Bun.sleep(30)
        await Bun.write(marker, "released")
      })
    }
  }`,
  )
  await using runtime = await startTuiPlugins(first.path, [[spec, { marker }]])
  const closing = TuiPluginRuntime.dispose()
  await TuiPluginRuntime.init({
    api: createTuiPluginApi(),
    config: createTuiResolvedConfig({ plugin: [] }),
    directory: second.path,
  })
  expect(await Bun.file(marker).text()).toBe("released")
  await closing
})
