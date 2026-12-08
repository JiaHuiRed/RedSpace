import { afterEach, expect } from "bun:test"
import { existsSync } from "node:fs"
import { rm } from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { Global } from "@redcode-ai/core/global"
import TEMPLATE_AGENTS from "../../src/project/template/AGENTS.md" with { type: "text" }
import { CrossSpawnSpawner } from "@redcode-ai/core/cross-spawn-spawner"
import { Cause, Effect, Exit, Fiber, Layer } from "effect"
import { bootstrap as cliBootstrap } from "../../src/cli/bootstrap"
import { InstanceLayer } from "../../src/project/instance-layer"
import { InstanceStore } from "../../src/project/instance-store"
import { disposeAllInstances, tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { waitGlobalBusEvent } from "../server/global-bus"
import { projectRoot } from "../../src/project/root"
import { Companion } from "../../src/companion/companion"
import { Soul } from "../../src/soul"

const it = testEffect(Layer.mergeAll(InstanceLayer.layer, CrossSpawnSpawner.defaultLayer))

// InstanceBootstrap must run before any code touches the instance —
// originally tracked by PRs #25389 and #25449, now a permanent
// invariant. The plugin config hook writes a marker file; the test
// bodies deliberately avoid Plugin/config directly. The marker only
// appears if InstanceBootstrap ran at the instance boundary.
//
// The boundaries below are transport-agnostic and stay.

afterEach(async () => {
  await disposeAllInstances()
})

const bootstrapFixture = Effect.gen(function* () {
  const dir = yield* tmpdirScoped({ git: true })
  const marker = path.join(dir, "config-hook-fired")
  const pluginFile = path.join(dir, "plugin.ts")
  yield* Effect.promise(() =>
    Bun.write(
      pluginFile,
      [
        `const MARKER = ${JSON.stringify(marker)}`,
        "export default async () => ({",
        "  config: async () => {",
        '    await Bun.write(MARKER, "ran")',
        "  },",
        "})",
        "",
      ].join("\n"),
    ),
  )
  yield* Effect.promise(() =>
    Bun.write(
      path.join(dir, "redcode.json"),
      JSON.stringify({
        $schema: "https://redcode.dev/config.json",
        plugin: [pathToFileURL(pluginFile).href],
      }),
    ),
  )
  return { directory: dir, marker }
})

function waitDisposed(directory: string) {
  return waitGlobalBusEvent({
    message: "timed out waiting for CLI bootstrap instance disposal",
    predicate: (event) => event.payload.type === "server.instance.disposed" && event.directory === directory,
  })
}

it.live("InstanceStore.provide runs InstanceBootstrap before effect", () =>
  Effect.gen(function* () {
    const tmp = yield* bootstrapFixture
    const store = yield* InstanceStore.Service

    yield* store.provide({ directory: tmp.directory }, Effect.succeed("ok"))

    expect(existsSync(tmp.marker)).toBe(true)
  }),
)

it.live("CLI bootstrap runs InstanceBootstrap before callback", () =>
  Effect.gen(function* () {
    const tmp = yield* bootstrapFixture

    yield* Effect.promise(() => cliBootstrap(tmp.directory, async () => "ok"))

    expect(existsSync(tmp.marker)).toBe(true)
  }),
)

it.live("CLI bootstrap disposes the instance when the callback rejects", () =>
  Effect.gen(function* () {
    const tmp = yield* bootstrapFixture
    const disposed = yield* waitDisposed(tmp.directory).pipe(Effect.forkScoped)

    const exit = yield* Effect.promise(() =>
      cliBootstrap(tmp.directory, async () => Promise.reject(new Error("boom"))),
    ).pipe(Effect.exit)

    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toMatchObject({ message: "boom" })
    yield* Fiber.join(disposed)
  }),
)

it.live("bootstrap seeds global engineering rules into the configured home without replacing local edits", () =>
  Effect.gen(function* () {
    const dir = yield* tmpdirScoped({ git: true })
    const home = yield* tmpdirScoped({ bare: true })
    const legacy = path.join(home, ".claude", "CLAUDE.md")
    const config = path.join(home, ".custom-config")
    const dest = path.join(config, "AGENTS.md")
    const originalHome = process.env.REDCODE_TEST_HOME
    const originalConfig = Global.Path.config
    const store = yield* InstanceStore.Service
    yield* Effect.acquireUseRelease(
      Effect.sync(() => {
        process.env.REDCODE_TEST_HOME = home
        Global.Path.config = config
      }),
      () =>
        Effect.gen(function* () {
          yield* Effect.promise(() => Bun.write(legacy, "# Existing global rules\n"))
          yield* store.load({ directory: dir })
          expect(existsSync(dest)).toBe(false)

          yield* Effect.promise(() => rm(legacy))
          yield* store.reload({ directory: dir })
          expect(yield* Effect.promise(() => Bun.file(dest).text())).toBe(TEMPLATE_AGENTS)
          expect(existsSync(path.join(home, ".redcode", "AGENTS.md"))).toBe(false)

          yield* Effect.promise(() => Bun.write(dest, "# Local engineering rules\n"))
          yield* store.reload({ directory: dir })
          expect(yield* Effect.promise(() => Bun.file(dest).text())).toBe("# Local engineering rules\n")
        }),
      () =>
        Effect.sync(() => {
          if (originalHome === undefined) delete process.env.REDCODE_TEST_HOME
          else process.env.REDCODE_TEST_HOME = originalHome
          Global.Path.config = originalConfig
        }),
    )
  }),
)

it.live("InstanceStore.reload runs InstanceBootstrap", () =>
  Effect.gen(function* () {
    const tmp = yield* bootstrapFixture
    const store = yield* InstanceStore.Service

    yield* store.reload({ directory: tmp.directory })

    expect(existsSync(tmp.marker)).toBe(true)
  }),
)

it.live("InstanceBootstrap uses project directory for non-git worktree", () =>
  Effect.gen(function* () {
    const dir = yield* tmpdirScoped({ bare: true })
    const store = yield* InstanceStore.Service

    yield* store.load({ directory: dir })

    // 260913 Red 非 Git 项目 worktree 是 "/"，bootstrap 应该用 projectRoot 回退到
    // ctx.directory，而不是在盘符根创建 .redcode/。
    const projectRedcode = path.join(dir, ".redcode", "MEMORY.md")
    expect(existsSync(projectRedcode)).toBe(true)
    expect(projectRoot({ worktree: "/", directory: dir })).toBe(dir)
  }),
)

it.live("scaffolded project MEMORY states document-first ownership, not the retired dual-write rule", () =>
  Effect.gen(function* () {
    const dir = yield* tmpdirScoped({ bare: true })
    yield* (yield* InstanceStore.Service).load({ directory: dir })

    // 模板曾落后于 261026 的正文归属口径；锁住新项目播种产物不再带回「全文入库」旧规则。
    const memory = yield* Effect.promise(() => Bun.file(path.join(dir, ".redcode", "MEMORY.md")).text())
    expect(memory).toContain("`.redcode/docs/`")
    expect(memory).not.toContain("缺一不可")
  }),
)

it.live("a registered companion workspace shares config without scaffolding engineering memory", () =>
  Effect.gen(function* () {
    const temp = yield* tmpdirScoped({ bare: true })
    const source = path.join(temp, "source")
    yield* Effect.promise(() => Bun.write(path.join(source, "workspace/SOUL.md"), "A companion."))
    yield* Effect.gen(function* () {
      const companions = yield* Companion.Service
      const profile = (yield* companions.importArchive({ source, id: "bootstrap-companion" })).profile
      const store = yield* InstanceStore.Service
      yield* store.load({ directory: profile.directory })
      expect(existsSync(path.join(profile.directory, ".redcode/MEMORY.md"))).toBe(false)
      expect(existsSync(path.join(profile.directory, ".redcode/docs/README.md"))).toBe(false)
      const entry = yield* companions.remember({ id: profile.id, text: "Our personal diary." })
      expect(existsSync(path.join(profile.directory, entry.path))).toBe(true)
      yield* store.reload({ directory: profile.directory })
      expect(existsSync(path.join(profile.directory, ".redcode/MEMORY.md"))).toBe(false)
    }).pipe(
      Effect.provide(Companion.defaultLayer),
      Effect.provideService(Companion.directory, path.join(temp, "companions")),
      Effect.provideService(Soul.directory, path.join(temp, "souls")),
    )
  }),
)
