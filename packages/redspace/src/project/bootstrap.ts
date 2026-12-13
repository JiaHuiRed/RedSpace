import { bundledResources, profileDirectory } from "@redcode-ai/core/profile"
import { writeFile } from "node:fs/promises"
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
import { Flag } from "@redcode-ai/core/flag/flag"
import { Config } from "@/config/config"
import { Companion } from "@/companion/companion"
import { Service } from "./bootstrap-service"
import { Reference } from "@/reference/reference"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { Global } from "@redcode-ai/core/global"
import path from "path"
import { projectRoot } from "./root"
import TEMPLATE_KARINA from "./template/souls/karina.md" with { type: "text" }
import TEMPLATE_YUQI from "./template/souls/yuqi.md" with { type: "text" }
import TEMPLATE_MEMORY from "./template/MEMORY.md" with { type: "text" }
import { writeSoulIfAbsent } from "@/soul/migration"

export { Service } from "./bootstrap-service"
export type { Interface } from "./bootstrap-service"

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    // Yield each bootstrap dep at layer init so `run` itself has R = never.
    // InstanceStore imports only the lightweight tag from bootstrap-service.ts,
    // so it can depend on bootstrap without importing this implementation graph.
    const config = yield* Config.Service
    const companions = yield* Companion.Service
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
        // 260606 Red Seed ~/.redcode/ with default templates on first run
        // 260805 Red 模板改内嵌（编译期 inline），不再从 ctx.directory/.opencode/ 读盘：
        // 装在仓库外的二进制（陌生人拿 release 的常态）找不到源文件，播种静默失败，
        // souls/ 永远是空的——而模板正文还写着「首次启动时自动播种」。
        const redcodeHome = Global.Path.config
        yield* fs.ensureDir(path.join(redcodeHome, "memory")).pipe(Effect.catchCause(Effect.logWarning))
        yield* fs.ensureDir(path.join(redcodeHome, "souls")).pipe(Effect.catchCause(Effect.logWarning))
        const soulDir = path.join(redcodeHome, "souls")
        const templates: Array<[content: string, dest: string]> = [
          // 260730 Karina 不再播种 USER.md：用户画像基本被 souls/*.md 覆盖，
          // 每轮多一道加载不值。称呼改用 config 的 username 字段。
          [TEMPLATE_MEMORY, path.join(redcodeHome, "MEMORY.md")],
        ]
        yield* Effect.forEach(
          [
            [TEMPLATE_KARINA, path.join(soulDir, "karina.md")],
            [TEMPLATE_YUQI, path.join(soulDir, "yuqi.md")],
          ] as const,
          ([content, dest]) =>
            Effect.sync(() => writeSoulIfAbsent(dest, content)).pipe(Effect.catchCause(Effect.logWarning)),
          { discard: true },
        )
        yield* Effect.forEach(templates, ([content, dest]) =>
          Effect.gen(function* () {
            const exists = yield* fs.existsSafe(dest)
            if (exists) return
            if (content) yield* fs.writeFileString(dest, content)
          }).pipe(Effect.catchCause(Effect.logWarning)),
        )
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
      // 260611 Red project-level .redcode/ auto-init with empty MEMORY.md
      // 261019 Red Memory V4：播种时把「私有边界」从纪律变成机制——.redcode/ 自带 `*` .gitignore
      //   （默认不入库，项目可自行加 `!` 例外），并建 .redcode/docs/ 承接私有进度；MEMORY 模板
      //   带当前工作路标格式与 docs/notes 决策笔记指引（否则新项目拿不到这套惯例——它们只写在
      //   RedCode 自己的工作区 AGENTS.md 里，别的工作区注入不到）。
      // Personal Chat keeps its own diary; it is not an engineering project to scaffold.
      // docs/notes/implemented/bug-fix/2026-11-17-chat-engineering-memory-boundary.md
      if (
        !Flag.REDCODE_DISABLE_PROJECT_CONFIG &&
        projectRoot(ctx) !== Global.Path.home &&
        !(yield* Companion.workspaceProfile(ctx.directory).pipe(
          Effect.provideService(Companion.Service, companions),
          Effect.orDie,
        ))
      ) {
        yield* Effect.gen(function* () {
          const root = projectRoot(ctx)
          if (standalone) {
            const directory = path.join(root, profileDirectory())
            yield* fs.ensureDir(directory)
            yield* Effect.tryPromise(() =>
              writeFile(path.join(directory, ".gitignore"), "*\n", { flag: "wx" }).catch(
                (error: NodeJS.ErrnoException) => {
                  if (error.code !== "EEXIST") throw error
                },
              ),
            )
            return
          }
          const hasOpencode = yield* fs.existsSafe(path.join(root, ".opencode"))
          const hasRedcode = yield* fs.existsSafe(path.join(root, ".redcode"))
          if (hasOpencode || hasRedcode) return
          const projectRedcode = path.join(root, ".redcode")
          yield* fs.ensureDir(projectRedcode)
          yield* fs.writeFileString(path.join(projectRedcode, ".gitignore"), "*\n")
          yield* fs.ensureDir(path.join(projectRedcode, "docs"))
          yield* fs.writeFileString(
            path.join(projectRedcode, "docs", "README.md"),
            "# 私有进度文档\n\n本机私有的任务进度、待办和环境资料放这里；在项目 MEMORY.md 的「当前进度」保留相关入口。\n\n- 按主题维护一份文档，标注进行中、已完成或已搁置及更新日期。\n- 记录当前状态、已完成结果、下一步与阻塞；状态变化时更新同一处。\n- 续接时沿索引读取相关文档。\n- 已有项目文档或决策约定可承接的内容写回原处。\n",
          )
          yield* fs.writeFileString(
            path.join(projectRedcode, "MEMORY.md"),
            "# 项目记忆\n\n> 当前进度与教训索引；详细资料放 `.redcode/docs/` 或已有项目文档，维护方式见 memory skill。\n\n## 当前进度\n\n- [当前目标、已完成结果、未完成事项和下一步入口]\n\n## 项目入口与约定\n\n- [路径或工具入口：用途与项目特有约束]\n\n## 教训索引\n\n- [触发条件：行动 → 正文路径或库条目标题]\n\n## 新增暂存\n\n暂无。\n",
          )
        }).pipe(Effect.catchCause(Effect.logWarning))
      }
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
    Companion.defaultLayer,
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
