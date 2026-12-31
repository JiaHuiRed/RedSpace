import { beforeAll, describe, expect, mock, test } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { pathToFileURL } from "url"
import { createTestKeymap } from "@opentui/keymap/testing"
import type { TuiAttentionSoundPack } from "@redcode-ai/plugin/tui"
import { Global } from "@redcode-ai/core/global"
import { Filesystem } from "@/util/filesystem"
import { PluginLoader } from "@/plugin/loader"
import { tmpdir } from "../../fixture/fixture"
import { writePlugin } from "../../fixture/plugin"
import { startTuiPlugins } from "../../fixture/tui-plugin"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"

const { allThemes, addTheme } = await import("../../../src/cli/cmd/tui/context/theme")
const { TuiPluginRuntime } = await import("../../../src/cli/cmd/tui/plugin/runtime")

const binary = new Uint8Array([0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0x00, 0x00, 0x01])
for (const [title, file, code] of [
  ["permanent file plugin load errors", "binary-plugin", binary],
  [
    "file plugin load errors caused by missing modules",
    "missing.ts",
    'import value from "./dep"; export default { id: "demo.retry.load", tui: async () => {}, value }',
  ],
  [
    "top-level plugin errors that look like resolver messages",
    "throw.ts",
    'throw new Error("Cannot find package intentional")',
  ],
] as const) {
  test(`does not retry ${title}`, async () => {
    await using tmp = await tmpdir()
    const spec = await writePlugin(tmp.path, file, code)
    const wait = mock(async () => {
      await Bun.write(path.join(tmp.path, "dep.ts"), 'export default "ready"')
    })
    const calls: Array<["start" | "error", boolean, string?]> = []
    const plugins = await PluginLoader.loadExternal({
      items: [{ spec, scope: "local", source: path.join(tmp.path, "tui.json") }],
      kind: "tui",
      wait,
      report: {
        start: (_, retry) => calls.push(["start", retry]),
        error: (_, retry, stage) => calls.push(["error", retry, stage]),
      },
    })
    expect(plugins).toEqual([])
    expect(wait).not.toHaveBeenCalled()
    expect(calls).toEqual([
      ["start", false],
      ["error", false, "load"],
    ])
  })
}

type Row = Record<string, unknown>
async function row(file: string): Promise<Row> {
  return Filesystem.readJson<Row>(file)
}

async function load() {
  await using tmp = await tmpdir()
  const dir = tmp.path
  const stamp = path.basename(dir)
  const localPluginPath = path.join(dir, "local-plugin.ts")
  const invalidPluginPath = path.join(dir, "invalid-plugin.ts")
  const preloadedPluginPath = path.join(dir, "preloaded-plugin.ts")
  const globalPluginPath = path.join(dir, "global-plugin.ts")
  const localSpec = pathToFileURL(localPluginPath).href
  const invalidSpec = pathToFileURL(invalidPluginPath).href
  const preloadedSpec = pathToFileURL(preloadedPluginPath).href
  const globalSpec = pathToFileURL(globalPluginPath).href
  const localThemeFile = `local-theme-${stamp}.json`
  const invalidThemeFile = `invalid-theme-${stamp}.json`
  const globalThemeFile = `global-theme-${stamp}.json`
  const preloadedThemeFile = `preloaded-theme-${stamp}.json`
  const localThemeName = localThemeFile.replace(/\.json$/, "")
  const invalidThemeName = invalidThemeFile.replace(/\.json$/, "")
  const globalThemeName = globalThemeFile.replace(/\.json$/, "")
  const preloadedThemeName = preloadedThemeFile.replace(/\.json$/, "")
  const localThemePath = path.join(dir, localThemeFile)
  const invalidThemePath = path.join(dir, invalidThemeFile)
  const globalThemePath = path.join(dir, globalThemeFile)
  const preloadedThemePath = path.join(dir, preloadedThemeFile)
  const localDest = path.join(dir, ".redcode", "themes", localThemeFile)
  const globalDest = path.join(Global.Path.config, "themes", globalThemeFile)
  const preloadedDest = path.join(dir, ".redcode", "themes", preloadedThemeFile)
  const fnMarker = path.join(dir, "function-called.txt")
  const localMarker = path.join(dir, "local-called.json")
  const invalidMarker = path.join(dir, "invalid-called.json")
  const globalMarker = path.join(dir, "global-called.json")
  const preloadedMarker = path.join(dir, "preloaded-called.json")

  await Bun.write(localThemePath, JSON.stringify({ theme: { primary: "#101010" } }, null, 2))
  await Bun.write(invalidThemePath, "{ invalid json }")
  await Bun.write(globalThemePath, JSON.stringify({ theme: { primary: "#202020" } }, null, 2))
  await Bun.write(preloadedThemePath, JSON.stringify({ theme: { primary: "#f0f0f0" } }, null, 2))
  await Bun.write(preloadedDest, JSON.stringify({ theme: { primary: "#303030" } }, null, 2))

  await Bun.write(
    localPluginPath,
    `import { createBindingLookup } from "@opentui/keymap/extras"

export const ignored = async (_input, options) => {
  if (!options?.fn_marker) return
  await Bun.write(options.fn_marker, "called")
}

export default {
  id: "demo.local",
  tui: async (api, options) => {
    if (!options?.marker) return
    const cfg_theme = api.tuiConfig.theme
    const cfg_diff = api.tuiConfig.diff_style
    const cfg_speed = api.tuiConfig.scroll_speed
    const cfg_accel = api.tuiConfig.scroll_acceleration?.enabled
    const has_keys = typeof api.keys.formatBindings === "function"
    const keybinds = createBindingLookup(options.keybinds ?? {
      "plugin.loader.local": "ctrl+shift+m",
      "plugin.loader.close": "escape",
    })
    const bindings = keybinds.gather("plugin.loader", ["plugin.loader.local", "plugin.loader.close"])
    const key_modal = bindings.find((item) => item.cmd === "plugin.loader.local")?.key
    const key_close = bindings.find((item) => item.cmd === "plugin.loader.close")?.key
    const off = api.keymap.registerLayer({
      commands: [{ name: "plugin.loader.local", run() {} }, { name: "plugin.loader.close", run() {} }],
      bindings,
    })
    off()
    const kv_before = api.kv.get(options.kv_key, "missing")
    api.kv.set(options.kv_key, "stored")
    const kv_after = api.kv.get(options.kv_key, "missing")
    const diff = api.state.session.diff(options.session_id)
    const todo = api.state.session.todo(options.session_id)
    const lsp = api.state.lsp()
    const mcp = api.state.mcp()
    const depth_before = api.ui.dialog.depth
    const open_before = api.ui.dialog.open
    const size_before = api.ui.dialog.size
    api.ui.dialog.setSize("large")
    const size_after = api.ui.dialog.size
    api.ui.dialog.replace(() => null)
    const depth_after = api.ui.dialog.depth
    const open_after = api.ui.dialog.open
    api.ui.dialog.clear()
    const open_clear = api.ui.dialog.open
    const before = api.theme.has(options.theme_name)
    const set_missing = api.theme.set(options.theme_name)
    await api.theme.install(options.theme_path)
    const after = api.theme.has(options.theme_name)
    const set_installed = api.theme.set(options.theme_name)
    const first = await Bun.file(options.dest).text()
    await Bun.write(options.source, JSON.stringify({ theme: { primary: "#fefefe" } }, null, 2))
    await api.theme.install(options.theme_path)
    const second = await Bun.file(options.dest).text()
    await Bun.write(
      options.marker,
      JSON.stringify({
        before,
        set_missing,
        after,
        set_installed,
        selected: api.theme.selected,
        same: first === second,
        key_modal,
        key_close,
        has_keys,
        kv_before,
        kv_after,
        kv_ready: api.kv.ready,
        diff_count: diff.length,
        diff_file: diff[0]?.file,
        todo_count: todo.length,
        todo_first: todo[0]?.content,
        lsp_count: lsp.length,
        mcp_count: mcp.length,
        mcp_first: mcp[0]?.name,
        depth_before,
        open_before,
        size_before,
        size_after,
        depth_after,
        open_after,
        open_clear,
        cfg_theme,
        cfg_diff,
        cfg_speed,
        cfg_accel,
      }),
    )
  },
}
`,
  )

  await Bun.write(
    invalidPluginPath,
    `export default {
  id: "demo.invalid",
  tui: async (api, options) => {
    if (!options?.marker) return
    const before = api.theme.has(options.theme_name)
    const set_missing = api.theme.set(options.theme_name)
    await api.theme.install(options.theme_path)
    const after = api.theme.has(options.theme_name)
    const set_installed = api.theme.set(options.theme_name)
    await Bun.write(
      options.marker,
      JSON.stringify({
        before,
        set_missing,
        after,
        set_installed,
      }),
    )
  },
}
`,
  )

  await Bun.write(
    preloadedPluginPath,
    `export default {
  id: "demo.preloaded",
  tui: async (api, options) => {
    if (!options?.marker) return
    const before = api.theme.has(options.theme_name)
    await api.theme.install(options.theme_path)
    const after = api.theme.has(options.theme_name)
    const text = await Bun.file(options.dest).text()
    await Bun.write(
      options.marker,
      JSON.stringify({
        before,
        after,
        text,
      }),
    )
  },
}
`,
  )

  await Bun.write(
    globalPluginPath,
    `export default {
  id: "demo.global",
  tui: async (api, options) => {
    if (!options?.marker) return
    await api.theme.install(options.theme_path)
    const has = api.theme.has(options.theme_name)
    const set_installed = api.theme.set(options.theme_name)
    await Bun.write(
      options.marker,
      JSON.stringify({
        has,
        set_installed,
        selected: api.theme.selected,
      }),
    )
  },
}
`,
  )

  try {
    expect(addTheme(preloadedThemeName, { theme: { primary: "#303030" } })).toBe(true)

    const localOpts = {
      fn_marker: fnMarker,
      marker: localMarker,
      source: path.join(dir, localThemeFile),
      dest: localDest,
      theme_path: `./${localThemeFile}`,
      theme_name: localThemeName,
      kv_key: "plugin_state_key",
      session_id: "ses_test",
      keybinds: { "plugin.loader.local": "ctrl+alt+m", "plugin.loader.close": "q" },
    }
    const invalidOpts = {
      marker: invalidMarker,
      theme_path: `./${invalidThemeFile}`,
      theme_name: invalidThemeName,
    }
    const preloadedOpts = {
      marker: preloadedMarker,
      dest: preloadedDest,
      theme_path: `./${preloadedThemeFile}`,
      theme_name: preloadedThemeName,
    }
    const globalOpts = {
      marker: globalMarker,
      theme_path: `./${globalThemeFile}`,
      theme_name: globalThemeName,
    }

    const config = createTuiResolvedConfig({
      plugin: [
        [localSpec, localOpts],
        [invalidSpec, invalidOpts],
        [preloadedSpec, preloadedOpts],
        [globalSpec, globalOpts],
      ],
      plugin_origins: [
        { spec: [localSpec, localOpts], scope: "local", source: path.join(dir, "tui.json") },
        { spec: [invalidSpec, invalidOpts], scope: "local", source: path.join(dir, "tui.json") },
        { spec: [preloadedSpec, preloadedOpts], scope: "local", source: path.join(dir, "tui.json") },
        {
          spec: [globalSpec, globalOpts],
          scope: "global",
          source: path.join(Global.Path.config, "tui.json"),
        },
      ],
    })

    await using runtime = await startTuiPlugins(dir, config, {
      tuiConfig: { theme: "smoke", diff_style: "stacked", scroll_speed: 1.5, scroll_acceleration: { enabled: true } },
      state: {
        session: {
          diff(sessionID) {
            if (sessionID !== "ses_test") return []
            return [{ file: "src/app.ts", additions: 3, deletions: 1 }]
          },
          todo(sessionID) {
            if (sessionID !== "ses_test") return []
            return [{ content: "ship it", status: "pending" }]
          },
        },
        lsp() {
          return [{ id: "ts", root: "/tmp/project", status: "connected" }]
        },
        mcp() {
          return [{ name: "github", status: "connected" }]
        },
      },
      theme: {
        has(name) {
          return allThemes()[name] !== undefined
        },
      },
    })
    const local = await row(localMarker)
    const global = await row(globalMarker)
    const invalid = await row(invalidMarker)
    const preloaded = await row(preloadedMarker)
    const fn_called = await Bun.file(fnMarker).exists()
    const local_installed = await fs.readFile(localDest, "utf8")
    const global_installed = await fs.readFile(globalDest, "utf8")
    const preloaded_installed = await fs.readFile(preloadedDest, "utf8")
    const leaked_local_to_global = await Bun.file(path.join(Global.Path.config, "themes", localThemeFile)).exists()
    const leaked_global_to_local = await Bun.file(path.join(dir, ".redcode", "themes", globalThemeFile)).exists()
    return {
      local,
      global,
      invalid,
      preloaded,
      fn_called,
      local_installed,
      global_installed,
      preloaded_installed,
      leaked_local_to_global,
      leaked_global_to_local,
      local_theme: localThemeName,
      global_theme: globalThemeName,
    }
  } finally {
    await fs.rm(globalDest, { force: true })
  }
}

test("continues loading when a plugin is missing config metadata", async () => {
  await using tmp = await tmpdir()
  const make = (id: string) =>
    writePlugin(
      tmp.path,
      id + ".ts",
      `export default {
    id: "demo.${id}", tui: async (_, { marker }) => { await Bun.write(marker, "called") }
  }`,
    )
  const bad = await make("missing-meta")
  const good = await make("next")
  const badMarker = path.join(tmp.path, "bad")
  const goodMarker = path.join(tmp.path, "next")
  const bareMarker = path.join(tmp.path, "plain")
  const bare = await writePlugin(
    tmp.path,
    "plain.ts",
    `export default {
    id: "demo.plain",
    tui: async (_, options) => { await Bun.write(${JSON.stringify(bareMarker)}, typeof options) }
  }`,
  )
  const source = path.join(tmp.path, "tui.json")
  const config = createTuiResolvedConfig({
    plugin: [[bad, { marker: badMarker }], [good, { marker: goodMarker }], bare],
    plugin_origins: [
      { spec: [good, { marker: goodMarker }], scope: "local", source },
      { spec: bare, scope: "local", source },
    ],
  })
  await using runtime = await startTuiPlugins(tmp.path, config)
  expect(await Bun.file(badMarker).exists()).toBe(false)
  expect(await Bun.file(goodMarker).text()).toBe("called")
  expect(await Bun.file(bareMarker).text()).toBe("undefined")
})

test("does not wait on permanent tui plugin startup failures", async () => {
  await using tmp = await tmpdir()
  const broken = [
    await writePlugin(tmp.path, "binary-plugin", binary),
    await writePlugin(tmp.path, "invalid.ts", 'export default { id: "demo.invalid.shape" }'),
    await writePlugin(tmp.path, "missing-id.ts", "export default { tui: async () => {} }"),
  ]
  const marker = path.join(tmp.path, "called")
  const good = await writePlugin(
    tmp.path,
    "good.ts",
    `export default {
    id: "demo.good.after-bad", tui: async () => { await Bun.write(${JSON.stringify(marker)}, "called") }
  }`,
  )
  await using runtime = await startTuiPlugins(tmp.path, [...broken, good])
  expect(runtime.wait).not.toHaveBeenCalled()
  expect(await Bun.file(marker).text()).toBe("called")
  const list = TuiPluginRuntime.list()
  expect(list.find((item) => item.id === "demo.good.after-bad")?.active).toBe(true)
  for (const spec of broken) expect(list.some((item) => item.spec === spec)).toBe(false)
})

test("initializes external tui plugins in config order", async () => {
  await using tmp = await tmpdir()
  const marker = path.join(tmp.path, "order")
  const a = await writePlugin(
    tmp.path,
    "order-a.ts",
    `
    import { appendFile } from "node:fs/promises"
    export default { id: "demo.a", tui: async (_, { marker }) => {
      await appendFile(marker, "a-start\\n")
      await appendFile(marker, "a-end\\n")
    }}
  `,
  )
  const b = await writePlugin(
    tmp.path,
    "order-b.ts",
    `
    import { appendFile } from "node:fs/promises"
    export default { id: "demo.b", tui: async (_, { marker }) => { await appendFile(marker, "b") } }
  `,
  )
  await using runtime = await startTuiPlugins(tmp.path, [
    [a, { marker }],
    [b, { marker }],
  ])
  expect(await Bun.file(marker).text()).toBe("a-start\na-end\nb")
})

test("does not bootstrap server plugins while initializing tui plugins", async () => {
  await using tmp = await tmpdir()
  const marker = path.join(tmp.path, "server-called")
  const spec = await writePlugin(
    tmp.path,
    "server.ts",
    `export default async () => {
    await Bun.write(${JSON.stringify(marker)}, "called")
    return {}
  }`,
  )
  await Bun.write(path.join(tmp.path, "redcode.json"), JSON.stringify({ plugin: [spec] }))
  await using runtime = await startTuiPlugins(tmp.path, [])
  expect(await Bun.file(marker).exists()).toBe(false)
})

describe("tui.plugin.loader", () => {
  let data: Awaited<ReturnType<typeof load>>

  beforeAll(async () => {
    data = await load()
  })

  test("passes keybind, kv, state, and dialog APIs to v1 plugins", () => {
    expect(data.local.key_modal).toBe("ctrl+alt+m")
    expect(data.local.key_close).toBe("q")
    expect(data.local.has_keys).toBe(true)
    expect(data.local.kv_before).toBe("missing")
    expect(data.local.kv_after).toBe("stored")
    expect(data.local.kv_ready).toBe(true)
    expect(data.local.diff_count).toBe(1)
    expect(data.local.diff_file).toBe("src/app.ts")
    expect(data.local.todo_count).toBe(1)
    expect(data.local.todo_first).toBe("ship it")
    expect(data.local.lsp_count).toBe(1)
    expect(data.local.mcp_count).toBe(1)
    expect(data.local.mcp_first).toBe("github")
    expect(data.local.depth_before).toBe(0)
    expect(data.local.open_before).toBe(false)
    expect(data.local.size_before).toBe("medium")
    expect(data.local.size_after).toBe("large")
    expect(data.local.depth_after).toBe(1)
    expect(data.local.open_after).toBe(true)
    expect(data.local.open_clear).toBe(false)
    expect(data.local.cfg_theme).toBe("smoke")
    expect(data.local.cfg_diff).toBe("stacked")
    expect(data.local.cfg_speed).toBe(1.5)
    expect(data.local.cfg_accel).toBe(true)
  })

  test("installs themes in the correct scope and remains resilient", () => {
    expect(data.local.before).toBe(false)
    expect(data.local.set_missing).toBe(false)
    expect(data.local.after).toBe(true)
    expect(data.local.set_installed).toBe(true)
    expect(data.local.selected).toBe(data.local_theme)
    expect(data.local.same).toBe(true)

    expect(data.global.has).toBe(true)
    expect(data.global.set_installed).toBe(true)
    expect(data.global.selected).toBe(data.global_theme)

    expect(data.invalid.before).toBe(false)
    expect(data.invalid.set_missing).toBe(false)
    expect(data.invalid.after).toBe(false)
    expect(data.invalid.set_installed).toBe(false)

    expect(data.preloaded.before).toBe(true)
    expect(data.preloaded.after).toBe(true)
    expect(data.preloaded.text).toContain("#303030")
    expect(data.preloaded.text).not.toContain("#f0f0f0")

    expect(data.fn_called).toBe(false)
    expect(data.local_installed).toContain("#101010")
    expect(data.local_installed).not.toContain("#fefefe")
    expect(data.global_installed).toContain("#202020")
    expect(data.preloaded_installed).toContain("#303030")
    expect(data.preloaded_installed).not.toContain("#f0f0f0")
    expect(data.leaked_local_to_global).toBe(false)
    expect(data.leaked_global_to_local).toBe(false)
  })
})

type Keymap = NonNullable<Parameters<typeof startTuiPlugins>[2]>["keymap"]

for (const [title, manual] of [
  ["auto-disposes plugin keymap layers", false],
  ["manual onDispose for plugin keymap layers stays idempotent", true],
] as const) {
  test(title, async () => {
    await using tmp = await tmpdir()
    const spec = await writePlugin(
      tmp.path,
      "keymap.ts",
      `export default {
      id: "demo.keymap",
      tui: async (api, { manual }) => {
        const off = api.keymap.registerLayer({
          commands: [{ name: "demo.keymap", run() {} }],
          bindings: [{ key: "ctrl+g", cmd: "demo.keymap" }],
        })
        if (manual) api.lifecycle.onDispose(off)
      }
    }`,
    )
    const drop = mock(() => {})
    const add = mock(() => drop)
    const keymap = {
      registerLayer(layer: { commands?: Array<{ name: string }> }) {
        return layer.commands?.some((item) => item.name === "demo.keymap") ? add() : () => {}
      },
    } as Keymap
    {
      await using runtime = await startTuiPlugins(tmp.path, [[spec, { manual }]], { keymap })
      expect(add).toHaveBeenCalledTimes(1)
      expect(drop).not.toHaveBeenCalled()
    }
    expect(drop).toHaveBeenCalledTimes(1)
  })
}

test("plugin keymap proxy preserves real keymap receiver", async () => {
  await using tmp = await tmpdir()
  const marker = path.join(tmp.path, "receiver")
  const spec = await writePlugin(
    tmp.path,
    "receiver.ts",
    `export default {
    id: "demo.keymap.receiver",
    tui: async (api, { marker }) => {
      api.keymap.setData("demo.receiver", "ok")
      await Bun.write(marker, String(api.keymap.getData("demo.receiver")))
    }
  }`,
  )
  const harness = createTestKeymap({ defaultKeys: true })
  using cleanup = { [Symbol.dispose]: () => harness.cleanup() }
  await using runtime = await startTuiPlugins(tmp.path, [[spec, { marker }]], {
    keymap: harness.keymap as unknown as Keymap,
  })
  expect(await Bun.file(marker).text()).toBe("ok")
  expect(harness.keymap.getData("demo.receiver")).toBe("ok")
})

test("auto-disposes plugin attention sound packs and resolves sound paths", async () => {
  await using tmp = await tmpdir()
  const absolute = path.join(tmp.path, "sounds", "default.mp3")
  const url = pathToFileURL(path.join(tmp.path, "sounds", "error.mp3")).href
  const spec = await writePlugin(
    tmp.path,
    "sounds.ts",
    `export default {
    id: "demo.attention.soundpack",
    tui: async (api) => {
      api.attention.soundboard.registerPack({
        id: "demo.pack",
        sounds: {
          default: ${JSON.stringify(absolute)},
          question: "sounds/question.mp3",
          done: "  sounds/done.mp3  ",
          subagent_done: "sounds/subagent-done.mp3",
          error: ${JSON.stringify(url)},
          nope: "sounds/nope.mp3",
          permission: "",
        },
      })
    }
  }`,
  )
  const packs: TuiAttentionSoundPack[] = []
  const drop = mock(() => {})
  const attention = {
    soundboard: {
      registerPack(pack: TuiAttentionSoundPack) {
        packs.push(pack)
        return drop
      },
    },
  }
  {
    await using runtime = await startTuiPlugins(tmp.path, [spec], { attention })
    expect(packs).toEqual([
      {
        id: "demo.pack",
        sounds: {
          default: path.join(tmp.path, "sounds", "default.mp3"),
          question: path.join(tmp.path, "sounds", "question.mp3"),
          done: path.join(tmp.path, "sounds", "done.mp3"),
          subagent_done: path.join(tmp.path, "sounds", "subagent-done.mp3"),
          error: path.join(tmp.path, "sounds", "error.mp3"),
        },
      },
    ])
    expect(drop).not.toHaveBeenCalled()
  }
  expect(drop).toHaveBeenCalledTimes(1)
})

test("auto-disposes plugin keymap transformers", async () => {
  await using tmp = await tmpdir()
  const spec = await writePlugin(
    tmp.path,
    "transformers.ts",
    `export default {
    id: "demo.transformers",
    tui: async (api) => {
      api.keymap.prependLayerBindingsTransformer((bindings) => bindings)
      api.keymap.appendLayerBindingsTransformer((bindings) => bindings)
      api.keymap.prependCommandTransformer(() => {})
      api.keymap.appendCommandTransformer(() => {})
    }
  }`,
  )
  const drop = mock(() => {})
  const track = mock(() => drop)
  const keymap = {
    registerLayer: () => () => {},
    prependLayerBindingsTransformer: track,
    appendLayerBindingsTransformer: track,
    prependCommandTransformer: track,
    appendCommandTransformer: track,
  } as unknown as Keymap
  {
    await using runtime = await startTuiPlugins(tmp.path, [spec], { keymap })
    expect(track).toHaveBeenCalledTimes(4)
    expect(drop).not.toHaveBeenCalled()
  }
  expect(drop).toHaveBeenCalledTimes(4)
})

test("updates installed theme when plugin metadata changes", async () => {
  await using tmp = await tmpdir()
  const themePath = path.join(tmp.path, "theme-update.json")
  const dest = path.join(tmp.path, ".redcode", "themes", "theme-update.json")
  const source = `export default {
    id: "demo.theme-update", tui: async (api, options) => { await api.theme.install(options.theme_path) }
  }`
  const spec = await writePlugin(tmp.path, "theme.ts", source)
  const start = () =>
    startTuiPlugins(tmp.path, [[spec, { theme_path: "./theme-update.json" }]], {
      theme: { has: (name) => allThemes()[name] !== undefined },
    })
  await Bun.write(themePath, JSON.stringify({ theme: { primary: "#111111" } }))
  {
    await using runtime = await start()
  }
  expect(await Bun.file(dest).text()).toContain("#111111")

  await Bun.write(themePath, JSON.stringify({ theme: { primary: "#222222" } }))
  await writePlugin(tmp.path, "theme.ts", source + "\n// v2")
  const stamp = new Date(Date.now() + 10_000)
  await fs.utimes(path.join(tmp.path, "theme.ts"), stamp, stamp)
  await fs.utimes(themePath, stamp, stamp)

  await using runtime = await start()
  const text = await Bun.file(dest).text()
  expect(text).toContain("#222222")
  expect(text).not.toContain("#111111")
  const list = await Filesystem.readJson<Record<string, { themes?: Record<string, { dest: string }> }>>(runtime.meta)
  expect(list["demo.theme-update"]?.themes?.["theme-update"]?.dest).toBe(dest)
})
