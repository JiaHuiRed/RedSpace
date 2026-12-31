import { describe, expect, mock, spyOn, test } from "bun:test"
import { Effect, Layer } from "effect"
import fs from "fs/promises"
import path from "path"
import { pathToFileURL } from "url"
import { CrossSpawnSpawner } from "@redcode-ai/core/cross-spawn-spawner"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { TestInstance, tmpdir } from "../fixture/fixture"
import { writeEscapingPlugin, writePlugin, writePluginPackage } from "../fixture/plugin"
import type { ConfigPlugin } from "@/config/plugin"
import { PluginLoader } from "@/plugin/loader"
import { testEffect } from "../lib/effect"
import type { Interface as PluginService } from "../../src/plugin/index"

const { Plugin } = await import("../../src/plugin/index")
const { readPackageThemes } = await import("../../src/plugin/shared")
const { Bus } = await import("../../src/bus")
const { Npm } = await import("@redcode-ai/core/npm")
const { TestConfig } = await import("../fixture/config")
const { RuntimeFlags } = await import("../../src/effect/runtime-flags")

const it = testEffect(Layer.mergeAll(CrossSpawnSpawner.defaultLayer, AppFileSystem.defaultLayer))
const npmSpec = "acme-plugin@1.0.0"
const origin = (source: string, spec: ConfigPlugin.Spec): ConfigPlugin.Origin => ({ spec, source, scope: "local" })
const install = Effect.acquireRelease(
  Effect.sync(() => spyOn(Npm, "add")),
  (add) => Effect.sync(() => add.mockRestore()),
)

const load = Effect.fn(function* (
  specs: ConfigPlugin.Spec[],
  options?: { pure?: boolean; use?: (plugin: PluginService) => Effect.Effect<unknown> },
) {
  const { directory } = yield* TestInstance
  const source = path.join(directory, "redcode.json")
  const config = { plugin: specs, plugin_origins: specs.map((spec) => origin(source, spec)) }
  const layer = Plugin.layer.pipe(
    Layer.provide(Bus.layer),
    Layer.provide(RuntimeFlags.layer({ disableDefaultPlugins: true, pure: options?.pure ?? false })),
    Layer.provide(
      TestConfig.layer({
        get: () => Effect.succeed(config),
        directories: () => Effect.succeed([directory]),
      }),
    ),
  )
  return yield* Effect.gen(function* () {
    const plugin = yield* Plugin.Service
    yield* plugin.init()
    if (options?.use) yield* options.use(plugin)
    return yield* plugin.status!()
  }).pipe(Effect.provide(layer))
})

const write = Effect.fn(function* (name: string, source: string) {
  const { directory } = yield* TestInstance
  return yield* Effect.promise(() => writePlugin(directory, name, source))
})

// Append instead of overwriting so duplicate calls and unexpected entrypoints remain visible.
const factory = (label = "called") => `async ({ directory }) => {
  const fs = await import("node:fs/promises")
  await fs.appendFile(directory + "/calls", ${JSON.stringify(label)})
  return {}
}`
const server = (label?: string) => `export default { id: "demo.server", server: ${factory(label)} }`
const calls = Effect.gen(function* () {
  const file = Bun.file(path.join((yield* TestInstance).directory, "calls"))
  return (yield* Effect.promise(() => file.exists())) ? yield* Effect.promise(() => file.text()) : ""
})

describe("plugin.loader.shared", () => {
  it.instance("reports origins without leaking options or registering a partially failed plugin", function* () {
    const first = yield* write("ready.ts", "export default async () => ({})")
    const last = yield* write(
      "failed.ts",
      `
      export const a = ${factory("started")}
      export const b = async () => { throw new Error("private error") }
    `,
    )
    const rows = yield* load([[first, { secret: "private option" }], last], {
      use: (plugin) => Effect.map(plugin.list(), (hooks) => expect(hooks).toHaveLength(1)),
    })
    expect(yield* calls).toBe("started")
    expect(rows.map(({ name, status }) => [name, status])).toEqual([
      ["ready.ts", "active"],
      ["failed.ts", "failed"],
    ])
    expect(rows[0]?.scope).toBe("local")
    expect(rows[0]?.target).toContain("ready.ts")
    expect(JSON.stringify(rows)).not.toContain("private")
  })

  for (const [title, source, expected] of [
    ["loads a file:// plugin function export", `export default ${factory()}`, "called"],
    [
      "deduplicates same function exported as default and named",
      `export const run = ${factory()}; export default run`,
      "called",
    ],
    [
      "uses only default v1 server plugin when present",
      `${server("default")}; export const named = ${factory("named")}`,
      "default",
    ],
    ["rejects v1 file server plugin without id", `export default { server: ${factory()} }`, ""],
    [
      "rejects v1 plugin that exports server and tui together",
      `export default { id: "mixed", server: ${factory()}, tui: async () => {} }`,
      "",
    ],
  ] as const) {
    it.instance(title, function* () {
      const file = yield* write("plugin.ts", source)
      const [row] = yield* load([file])
      expect(row?.status).toBe(expected ? "active" : "failed")
      expect(yield* calls).toBe(expected)
    })
  }

  it.instance("resolves npm plugin specs with explicit and default versions", function* () {
    const { directory } = yield* TestInstance
    const packages = new Map<string, string>()
    for (const [name, version] of [
      ["acme-plugin", "latest"],
      ["scope-plugin", "2.3.4"],
    ] as const) {
      const dir = path.join(directory, "node_modules", name)
      packages.set(`${name}@${version}`, dir)
      yield* Effect.promise(() =>
        writePluginPackage(
          dir,
          { name, main: "./index.js" },
          {
            "index.js": `export default { server: ${factory(name + "\n")} }`,
          },
        ),
      )
    }
    const add = yield* install
    add.mockImplementation(async (spec) => {
      const directory = packages.get(spec)
      if (!directory) throw new Error(`Unexpected package ${spec}`)
      return { directory, entrypoint: undefined }
    })
    yield* load(["acme-plugin", "scope-plugin@2.3.4"])
    expect(add.mock.calls).toContainEqual(["acme-plugin@latest"])
    expect(add.mock.calls).toContainEqual(["scope-plugin@2.3.4"])
    expect((yield* calls).trim().split("\n")).toEqual(["acme-plugin", "scope-plugin"])
  })

  for (const [title, manifest, entry] of [
    [
      "loads npm server plugin from package ./server export",
      { exports: { ".": "./index.js", "./server": "./server.js", "./tui": "./tui.js" } },
      "server.js",
    ],
    [
      "loads npm server plugin from package server export without leading dot",
      { exports: { ".": "./index.js", "./server": "dist/server.js" } },
      "dist/server.js",
    ],
    ["loads npm server plugin from package main without leading dot", { main: "dist/index.js" }, "dist/index.js"],
  ] as const) {
    it.instance(title, function* () {
      const directory = path.join((yield* TestInstance).directory, "node_modules", "acme-plugin")
      yield* Effect.promise(() =>
        writePluginPackage(directory, manifest, {
          "index.js": 'throw new Error("main loaded")',
          "tui.js": 'throw new Error("tui loaded")',
          [entry]: `export default { server: ${factory()} }`,
        }),
      )
      const add = yield* install
      add.mockResolvedValue({ directory, entrypoint: undefined })
      yield* load([npmSpec])
      expect(yield* calls).toBe("called")
    })
  }

  it.instance("falls back to directory index when exports server entry is missing on disk", function* () {
    const dir = path.join((yield* TestInstance).directory, "plugin")
    const main = "./dist/index.js"
    yield* Effect.promise(() =>
      writePluginPackage(
        dir,
        { main, exports: { "./server": { import: main } } },
        {
          "index.ts": server(),
        },
      ),
    )
    yield* load([pathToFileURL(dir).href])
    expect(yield* calls).toBe("called")
  })

  it.instance("prefers bun export condition over import for server entry", function* () {
    const dir = path.join((yield* TestInstance).directory, "plugin")
    const manifest = { exports: { "./server": { bun: "./index.ts", import: "./dist/index.js" } } }
    yield* Effect.promise(() =>
      writePluginPackage(dir, manifest, {
        "index.ts": server("bun"),
        "dist/index.js": server("import"),
      }),
    )
    yield* load([pathToFileURL(dir).href])
    expect(yield* calls).toBe("bun")
  })

  for (const [title, setup] of [
    [
      "does not use npm package exports dot for server entry",
      (dir: string) => writePluginPackage(dir, { exports: { ".": "./index.js" } }, { "index.js": server() }),
    ],
    [
      "rejects npm server export that resolves outside plugin directory",
      (dir: string) => writeEscapingPlugin(dir, "server", server()),
    ],
  ] as const) {
    it.instance(title, function* () {
      const directory = path.join((yield* TestInstance).directory, "node_modules", "acme-plugin")
      yield* Effect.promise(() => setup(directory))
      const add = yield* install
      add.mockResolvedValue({ directory, entrypoint: undefined })
      const [row] = yield* load([npmSpec])
      expect(row?.status).toBe("failed")
      expect(yield* calls).toBe("")
    })
  }

  it.instance("skips legacy codex and copilot auth plugin specs", function* () {
    const add = yield* install
    add.mockRejectedValue(new Error("offline"))
    yield* load(["redcode-openai-codex-auth@1.0.0", "redcode-copilot-auth@1.0.0", "regular-plugin@1.0.0"])
    expect(add.mock.calls).toEqual([["regular-plugin@1.0.0"]])
  })

  const expectNextPlugin = Effect.fn(function* (broken: string) {
    const ok = yield* write("ok.ts", server("ok"))
    const rows = yield* load([broken, ok])
    expect(rows.map((row) => row.status)).toEqual(["failed", "active"])
    expect(yield* calls).toBe("ok")
  })

  it.instance("skips broken plugin when install fails", function* () {
    const add = yield* install
    add.mockRejectedValue(new Error("offline"))
    yield* expectNextPlugin("broken-plugin@9.9.9")
    expect(add).toHaveBeenCalledWith("broken-plugin@9.9.9")
  })

  for (const [failure, source] of [
    ["plugin init throws", 'export default async () => { throw new Error("boom") }'],
    ["plugin module has invalid export", 'export default { id: "demo.invalid", nope: true }'],
    ["plugin import fails", undefined],
  ] as const) {
    it.instance(`continues loading plugins when ${failure}`, function* () {
      const { directory } = yield* TestInstance
      const broken = source ? yield* write("broken.ts", source) : pathToFileURL(path.join(directory, "missing.ts")).href
      yield* expectNextPlugin(broken)
    })
  }

  it.instance("continues trigger chain when a plugin hook throws", function* () {
    const hook = (id: string, body: string) => `export default {
      id: "demo.${id}", server: async () => ({ "tool.use.pre": async (_, output) => { ${body} } })
    }`
    const first = yield* write("a.ts", hook("a", 'output.order.push("a"); throw new Error("boom")'))
    const next = yield* write("b.ts", hook("b", 'output.order.push("b")'))
    const output: { order: string[] } = { order: [] }
    yield* load([first, next], {
      use: (plugin) =>
        plugin.trigger("tool.use.pre", { tool: "bash", sessionID: "ses_x", callID: "c", args: {} }, output),
    })
    expect(output.order).toEqual(["a", "b"])
  })

  it.instance("loads object plugin via plugin.server", function* () {
    const file = yield* write(
      "object.ts",
      `const plugin = { id: "demo.object", server: ${factory()} }; export default plugin`,
    )
    yield* load([file])
    expect(yield* calls).toBe("called")
  })

  it.instance("passes tuple plugin options into server plugin", function* () {
    const file = yield* write(
      "plugin.ts",
      `export default {
      id: "demo.tuple",
      server: async ({ directory }, options) => {
        await Bun.write(directory + "/calls", JSON.stringify(options))
        return {}
      }
    }`,
    )
    const options = { source: "tuple", enabled: true }
    yield* load([[file, options]])
    expect(JSON.parse(yield* calls)).toEqual(options)
  })

  it.instance("initializes server plugins in config order", function* () {
    const a = yield* write(
      "a.ts",
      `
      import { appendFile } from "node:fs/promises"
      export default { id: "demo.a", server: async ({ directory }) => {
        await appendFile(directory + "/calls", "a-start\\n")
        await appendFile(directory + "/calls", "a-end\\n")
        return {}
      }}
    `,
    )
    const b = yield* write("b.ts", server("b"))
    yield* load([a, b])
    expect(yield* calls).toBe("a-start\na-end\nb")
  })

  it.instance("skips external plugins in pure mode", function* () {
    const file = yield* write("plugin.ts", server())
    const [row] = yield* load([file], { pure: true })
    expect(row?.status).toBe("disabled")
    expect(yield* calls).toBe("")
  })
})

describe("plugin themes", () => {
  test("resolves oc-themes in manifest order without duplicate paths", async () => {
    await using tmp = await tmpdir()
    const dir = tmp.path
    const json = { "oc-themes": ["themes/one.json", "./themes/one.json", "themes/two.json"] }
    const list = readPackageThemes("acme-plugin", { dir, pkg: path.join(dir, "package.json"), json })
    expect(list).toEqual([
      AppFileSystem.resolve(path.join(dir, "themes", "one.json")),
      AppFileSystem.resolve(path.join(dir, "themes", "two.json")),
    ])
  })

  test("rejects oc-themes path traversal", async () => {
    await using tmp = await tmpdir()
    const dir = tmp.path
    const json = { "oc-themes": ["../escape.json"] }
    expect(() => readPackageThemes("acme", { dir, pkg: path.join(dir, "package.json"), json })).toThrow(
      "outside plugin directory",
    )
  })

  for (const stage of ["missing", "finish"] as const) {
    test(`passes theme metadata to ${stage} for a package ${stage === "finish" ? "with" : "without"} a tui entry`, async () => {
      await using tmp = await tmpdir()
      const directory = path.join(tmp.path, "acme-plugin")
      const entry = stage === "finish"
      await writePluginPackage(
        directory,
        {
          "oc-themes": ["themes/night.json"],
          ...(entry && { exports: { "./tui": "./tui.js" } }),
        },
        {
          "themes/night.json": "{}",
          ...(entry && { "tui.js": 'export default { id: "demo", tui: async () => {} }' }),
        },
      )
      using add = spyOn(Npm, "add").mockResolvedValue({ directory, entrypoint: undefined })
      const missing = mock(() => {})
      const read = async (item: PluginLoader.Loaded | PluginLoader.Missing) => {
        if (!item.pkg) return
        const themes = readPackageThemes(item.spec, item.pkg)
        if (themes.length) return { spec: item.spec, target: item.target, themes }
      }
      const loaded = await PluginLoader.loadExternal({
        items: [origin(tmp.path, npmSpec)],
        kind: "tui",
        ...(entry ? { finish: read } : { missing: read }),
        report: { missing },
      })
      expect(loaded).toEqual([
        {
          spec: npmSpec,
          target: directory,
          themes: [AppFileSystem.resolve(path.join(directory, "themes", "night.json"))],
        },
      ])
      expect(missing).not.toHaveBeenCalled()
    })
  }
})

describe("plugin retries", () => {
  test("retries failed file plugins once after wait and keeps order", async () => {
    await using tmp = await tmpdir()
    const dirs = ["a", "b"].map((name) => path.join(tmp.path, name))
    for (const dir of dirs) await fs.mkdir(dir)
    const specs = dirs.map((dir) => pathToFileURL(dir).href)
    const wait = mock(async () => {
      for (const dir of dirs) await Bun.write(path.join(dir, "index.ts"), "export default {}")
    })
    const attempts: Array<[string, boolean]> = []
    const loaded = await PluginLoader.loadExternal({
      items: specs.map((spec) => origin(tmp.path, spec)),
      kind: "tui",
      wait,
      report: { start: (candidate, retry) => attempts.push([candidate.plan.spec, retry]) },
    })
    const [a, b] = specs
    expect(wait).toHaveBeenCalledTimes(1)
    expect(attempts).toEqual([
      [a, false],
      [b, false],
      [a, true],
      [b, true],
    ])
    expect(loaded.map((item) => item.spec)).toEqual(specs)
  })

  for (const [title, stage] of [
    ["does not retry permanent file plugin entry errors", "entry"],
    ["does not wait or retry npm plugin failures", "install"],
  ] as const) {
    test(title, async () => {
      await using tmp = await tmpdir()
      using add = stage === "install" ? spyOn(Npm, "add").mockRejectedValue(new Error("boom")) : undefined
      const dir = path.join(tmp.path, "bad-entry")
      if (stage === "entry") await writePluginPackage(dir, { exports: { "./tui": "../outside.js" } }, {})
      const spec = stage === "entry" ? pathToFileURL(dir).href : npmSpec
      const wait = mock(async () => {})
      const errors: Array<[string, boolean]> = []
      const loaded = await PluginLoader.loadExternal({
        items: [origin(tmp.path, spec)],
        kind: "tui",
        wait,
        report: { error: (_candidate, retry, stage) => errors.push([stage, retry]) },
      })
      expect(loaded).toEqual([])
      expect(wait).not.toHaveBeenCalled()
      expect(errors).toEqual([[stage, false]])
    })
  }

  test("does not retry file plugins when finish returns undefined", async () => {
    await using tmp = await tmpdir()
    const spec = await writePlugin(tmp.path, "plugin.ts", "export default {}")
    const wait = mock(async () => {})
    const finish = mock(async () => undefined)
    const loaded = await PluginLoader.loadExternal({
      items: [origin(tmp.path, spec)],
      kind: "tui",
      wait,
      finish,
    })
    expect(wait).not.toHaveBeenCalled()
    expect(finish).toHaveBeenCalledTimes(1)
    expect(loaded).toEqual([])
  })
})
