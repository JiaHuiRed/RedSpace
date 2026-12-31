import { expect, spyOn, test } from "bun:test"
import path from "path"
import { pathToFileURL } from "url"
import { Npm } from "@redcode-ai/core/npm"
import { tmpdir } from "../../fixture/fixture"
import { writeEscapingPlugin, writePluginPackage } from "../../fixture/plugin"
import { startTuiPlugins } from "../../fixture/tui-plugin"

const { TuiPluginRuntime } = await import("../../../src/cli/cmd/tui/plugin/runtime")

async function load(dir: string, source: "npm" | "file", marker?: string) {
  const directory = path.join(dir, "plugin")
  const spec = source === "npm" ? "acme-plugin@1.0.0" : pathToFileURL(directory).href
  using install =
    source === "npm" ? spyOn(Npm, "add").mockResolvedValue({ directory, entrypoint: undefined }) : undefined
  await using runtime = await startTuiPlugins(dir, [marker ? [spec, { marker }] : spec])
  return TuiPluginRuntime.list().find((item) => item.spec === spec)
}

for (const [title, id] of [
  ["loads npm tui plugin from package ./tui export", "demo.tui.export"],
  ["uses npm package name when tui plugin id is omitted", undefined],
] as const) {
  test(title, async () => {
    await using tmp = await tmpdir()
    const marker = path.join(tmp.path, "called")
    const manifest = { exports: { ".": "./index.js", "./server": "./server.js", "./tui": "./tui.js" } }
    await writePluginPackage(path.join(tmp.path, "plugin"), manifest, {
      "index.js": 'throw new Error("main loaded")',
      "server.js": 'throw new Error("server loaded")',
      "tui.js": `export default {
        ${id ? `id: ${JSON.stringify(id)},` : ""}
        tui: async (_api, options) => { await Bun.write(options.marker, "called") }
      }`,
    })
    const plugin = await load(tmp.path, "npm", marker)
    expect(plugin).toMatchObject({ id: id ?? "acme-plugin", source: "npm", enabled: true, active: true })
    expect(await Bun.file(marker).text()).toBe("called")
  })
}

const tui = (marker: string) => `async () => { await Bun.write(${JSON.stringify(marker)}, "called") }`
const plugin = (marker: string) => `export default { id: "demo.tui", tui: ${tui(marker)} }`

for (const [title, source, manifest, entry] of [
  ["does not use npm package exports dot for tui entry", "npm", { exports: { ".": "./index.js" } }, "index.js"],
  ["does not use npm package main for tui entry", "npm", { main: "./index.js" }, "index.js"],
  ["does not use directory package main for tui entry", "file", { main: "./main.js" }, "main.js"],
] as const) {
  test(title, async () => {
    await using tmp = await tmpdir()
    const marker = path.join(tmp.path, "called")
    await writePluginPackage(path.join(tmp.path, "plugin"), manifest, { [entry]: plugin(marker) })
    using warn = spyOn(console, "warn").mockImplementation(() => {})
    using error = spyOn(console, "error").mockImplementation(() => {})
    expect(await load(tmp.path, source)).toBeUndefined()
    expect(await Bun.file(marker).exists()).toBe(false)
    expect(error).not.toHaveBeenCalled()
    expect(warn.mock.calls.some(([msg]) => String(msg).includes("tui plugin has no entrypoint"))).toBe(true)
  })
}

test("rejects npm tui export that resolves outside plugin directory", async () => {
  await using tmp = await tmpdir()
  const marker = path.join(tmp.path, "called")
  await writeEscapingPlugin(path.join(tmp.path, "plugin"), "tui", plugin(marker))
  using error = spyOn(console, "error").mockImplementation(() => {})
  expect(await load(tmp.path, "npm")).toBeUndefined()
  expect(error.mock.calls.some(([msg]) => String(msg).includes("outside plugin directory"))).toBe(true)
  expect(await Bun.file(marker).exists()).toBe(false)
})

test("rejects npm tui plugin that exports server and tui together", async () => {
  await using tmp = await tmpdir()
  const marker = path.join(tmp.path, "called")
  await writePluginPackage(
    path.join(tmp.path, "plugin"),
    { exports: { "./tui": "./tui.js" } },
    {
      "tui.js": `export default { id: "demo.mixed", server: async () => ({}), tui: ${tui(marker)} }`,
    },
  )
  using error = spyOn(console, "error").mockImplementation(() => {})
  expect(await load(tmp.path, "npm")).toBeUndefined()
  expect(error.mock.calls.some(([msg]) => String(msg).includes("either server() or tui()"))).toBe(true)
  expect(await Bun.file(marker).exists()).toBe(false)
})

test("uses directory index fallback for tui when package.json is missing", async () => {
  await using tmp = await tmpdir()
  const marker = path.join(tmp.path, "called")
  await Bun.write(path.join(tmp.path, "plugin", "index.ts"), plugin(marker))
  expect(await load(tmp.path, "file")).toMatchObject({ id: "demo.tui", active: true })
  expect(await Bun.file(marker).text()).toBe("called")
})
