import { bundledResources } from "@redcode-ai/core/profile"
import { Plugin } from "../plugin"
import { Format } from "../format"
import { LSP } from "@/lsp/lsp"
import { File } from "../file"
import { Snapshot } from "../snapshot"
import * as Project from "./project"
import * as Vcs from "./vcs"
import { Bus } from "../bus"
import { InstanceState } from "@/effect/instance-state"
import { FileWatcher } from "@/file/watcher"
import { ShareNext } from "@/share/share-next"
import { Effect, Layer } from "effect"
import { Config } from "@/config/config"
import { Service } from "./bootstrap-service"
import { Reference } from "@/reference/reference"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { Global } from "@redcode-ai/core/global"
import path from "path"
export { Service } from "./bootstrap-service"
export type { Interface } from "./bootstrap-service"

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    // Yield each bootstrap dep at layer init so `run` itself has R = never.
    // InstanceStore imports only the lightweight tag from bootstrap-service.ts,
    // so it can depend on bootstrap without importing this implementation graph.
    const config = yield* Config.Service
    const file = yield* File.Service
    const fileWatcher = yield* FileWatcher.Service
    const format = yield* Format.Service
    const lsp = yield* LSP.Service
    const plugin = yield* Plugin.Service
    const project = yield* Project.Service
    const reference = yield* Reference.Service
    const shareNext = yield* ShareNext.Service
    const snapshot = yield* Snapshot.Service
    const vcs = yield* Vcs.Service
    const fs = yield* AppFileSystem.Service

    const run = Effect.gen(function* () {
      const ctx = yield* InstanceState.context
      yield* Effect.logInfo("bootstrapping").pipe(Effect.annotateLogs("directory", ctx.directory))
      const standalone = Boolean(bundledResources())
      if (!standalone) {
        const redcodeHome = Global.Path.config
        // 只有运行中的 RedSpace 源码仓库或可执行文件随附的技能能补到个人目录。
        // 普通工作区的扩展由项目配置发现，不能因打开工程就影响其他项目。
        yield* Effect.gen(function* () {
          const dest = path.join(redcodeHome, "skill")
          const modulePath = path.relative(ctx.directory, import.meta.dirname)
          const source = path.join(ctx.directory, "seed", "skill")
          const adjacent = path.resolve(path.dirname(process.execPath), "../seed/skill")
          const ownCheckout = modulePath === path.join("packages", "redspace", "src", "project") ||
            modulePath === path.join("packages", "redspace", "dist", "node")
          const root = ownCheckout && (yield* fs.isDir(source)) ? source : adjacent
          if (!(yield* fs.isDir(root))) {
            if (!(yield* fs.existsSafe(dest))) yield* Effect.logWarning("skill seeding skipped: no bundled seed/skill")
            return
          }
          yield* fs.ensureDir(dest)
          const entries = yield* fs.readDirectoryEntries(root)
          for (const entry of entries) {
            if (entry.type !== "directory") continue
            const target = path.join(dest, entry.name)
            if (yield* fs.existsSafe(target)) continue
            yield* fs.copy(path.join(root, entry.name), target).pipe(Effect.catchCause(Effect.logWarning))
          }
        }).pipe(Effect.catchCause(Effect.logWarning))
      }
      // Workspace files are created by the first Code session, after the product mode is known.
      // everything depends on config so eager load it for nice traces
      yield* config.get()
      // Plugin can mutate config so it has to be initialized before anything else.
      yield* plugin.init()
      // Each service self-manages its own slow work via Effect.forkScoped against
      // its per-instance state scope. We just await materialization here.
      yield* Effect.forEach(
        [reference, lsp, shareNext, format, file, fileWatcher, vcs, snapshot, project],
        (s) => s.init().pipe(Effect.catchCause((cause) => Effect.logWarning("init failed", { cause }))),
        { concurrency: "unbounded", discard: true },
      ).pipe(Effect.withSpan("InstanceBootstrap.init"))
    }).pipe(Effect.withSpan("InstanceBootstrap"))

    return Service.of({ run })
  }),
)

export const defaultLayer: Layer.Layer<Service> = layer.pipe(
  Layer.provide([
    Bus.layer,
    Config.defaultLayer,
    File.defaultLayer,
    FileWatcher.defaultLayer,
    Format.defaultLayer,
    LSP.defaultLayer,
    Plugin.defaultLayer,
    Project.defaultLayer,
    Reference.defaultLayer,
    ShareNext.defaultLayer,
    Snapshot.defaultLayer,
    Vcs.defaultLayer,
    AppFileSystem.defaultLayer,
  ]),
)

export * as InstanceBootstrap from "./bootstrap"
