import { afterEach, describe, expect } from "bun:test"
import { realpathSync } from "fs"
import path from "path"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { CrossSpawnSpawner } from "@redcode-ai/core/cross-spawn-spawner"
import { Cause, Deferred, Effect, Exit, Fiber, Layer } from "effect"
import { GlobalBus, type GlobalEvent } from "../../src/bus/global"
import { Git } from "../../src/git"
import { InstanceRef } from "../../src/effect/instance-ref"
import { InstanceRuntime } from "../../src/project/instance-runtime"
import { SessionID } from "../../src/session/schema"
import { SessionStatus } from "../../src/session/status"
import { Worktree } from "../../src/worktree"
import { disposeAllInstances, provideInstance, TestInstance } from "../fixture/fixture"
import { pollWithTimeout, testEffect } from "../lib/effect"

const it = testEffect(
  Layer.mergeAll(
    Worktree.defaultLayer,
    SessionStatus.defaultLayer,
    AppFileSystem.defaultLayer,
    CrossSpawnSpawner.defaultLayer,
    Git.defaultLayer,
  ),
)
const wintest = process.platform !== "win32" ? it.instance : it.instance.skip

function normalize(input: string) {
  return input.replace(/\\/g, "/").toLowerCase()
}

const waitReady = Effect.fn("WorktreeTest.waitReady")(function* () {
  const ready = yield* Deferred.make<{ name: string; branch?: string }>()
  const on = (evt: GlobalEvent) => {
    if (evt.payload.type !== Worktree.Event.Ready.type) return
    Deferred.doneUnsafe(ready, Effect.succeed(evt.payload.properties))
  }

  GlobalBus.on("event", on)
  yield* Effect.addFinalizer(() => Effect.sync(() => GlobalBus.off("event", on)))

  return yield* Deferred.await(ready).pipe(
    Effect.timeoutOrElse({
      duration: "10 seconds",
      orElse: () => Effect.fail(new Error("timed out waiting for worktree.ready")),
    }),
  )
})

const removeCreatedWorktree = (directory: string) =>
  Effect.gen(function* () {
    const svc = yield* Worktree.Service
    const ctx = yield* Effect.gen(function* () {
      return yield* InstanceRef
    }).pipe(provideInstance(directory))
    if (!ctx) return yield* Effect.die(new Error("missing test instance"))
    yield* Effect.promise(() => InstanceRuntime.disposeInstance(ctx))
    const ok = yield* svc.remove({ directory })
    if (!ok) return yield* Effect.fail(new Error(`failed to remove worktree ${directory}`))
  })

const withCreatedWorktree = <A, E, R>(
  input: Parameters<Worktree.Interface["create"]>[0],
  use: (created: { info: Worktree.Info; ready: { name: string; branch?: string } }) => Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Effect.gen(function* () {
      const svc = yield* Worktree.Service
      const ready = yield* waitReady().pipe(Effect.forkScoped)
      const info = yield* svc.create(input)
      const props = yield* Fiber.join(ready)
      return { info, ready: props }
    }),
    use,
    ({ info }) => removeCreatedWorktree(info.directory),
  )

const gitResult = Effect.fn("WorktreeTest.gitResult")(function* (cwd: string, args: string[]) {
  const service = yield* Git.Service
  return yield* service.command(args, { cwd })
})

const git = Effect.fn("WorktreeTest.git")(function* (cwd: string, args: string[]) {
  const result = yield* gitResult(cwd, args)
  if (result.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`)
  return result.text
})

describe("Worktree", () => {
  afterEach(() => disposeAllInstances())

  describe("makeWorktreeInfo", () => {
    it.instance(
      "returns info with name, branch, and directory",
      () =>
        Effect.gen(function* () {
          const svc = yield* Worktree.Service
          const info = yield* svc.makeWorktreeInfo()

          expect(info.name).toBeDefined()
          expect(typeof info.name).toBe("string")
          expect(info.branch).toBe(`redcode/${info.name}`)
          expect(info.directory).toContain(info.name)
        }),
      { git: true },
    )

    it.instance(
      "uses provided name as base",
      () =>
        Effect.gen(function* () {
          const svc = yield* Worktree.Service
          const info = yield* svc.makeWorktreeInfo({ name: "my-feature" })

          expect(info.name).toBe("my-feature")
          expect(info.branch).toBe("redcode/my-feature")
        }),
      { git: true },
    )

    it.instance(
      "slugifies the provided name",
      () =>
        Effect.gen(function* () {
          const svc = yield* Worktree.Service
          const info = yield* svc.makeWorktreeInfo({ name: "My Feature Branch!" })

          expect(info.name).toBe("my-feature-branch")
        }),
      { git: true },
    )

    it.instance(
      "omits branch for detached info",
      () =>
        Effect.gen(function* () {
          const test = yield* TestInstance
          const svc = yield* Worktree.Service
          yield* git(test.directory, ["branch", "redcode/my-feature"])

          const info = yield* svc.makeWorktreeInfo({ name: "my-feature", detached: true })

          expect(info.name).toBe("my-feature")
          expect(info.branch).toBeUndefined()
        }),
      { git: true },
    )

    it.instance("fails with NotGitError for non-git directories", () =>
      Effect.gen(function* () {
        const svc = yield* Worktree.Service
        const exit = yield* Effect.exit(svc.makeWorktreeInfo())

        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
          const error = Cause.squash(exit.cause)
          expect(error).toBeInstanceOf(Worktree.NotGitError)
          if (error instanceof Worktree.NotGitError) expect(error._tag).toBe("WorktreeNotGitError")
        }
      }),
    )

    wintest(
      "creates detached git worktree when info has no branch",
      () =>
        Effect.gen(function* () {
          const test = yield* TestInstance
          const svc = yield* Worktree.Service
          const info = yield* svc.makeWorktreeInfo({ name: "detached-test", detached: true })
          const ready = yield* waitReady().pipe(Effect.forkScoped)
          yield* svc.createFromInfo(info)

          const list = yield* git(test.directory, ["worktree", "list", "--porcelain"])
          const normalizedList = normalize(list)
          const normalizedDir = normalize(info.directory)
          expect(normalizedList).toContain(normalizedDir)

          const branch = yield* gitResult(info.directory, ["symbolic-ref", "-q", "--short", "HEAD"])
          expect(branch.code).not.toBe(0)

          const props = yield* Fiber.join(ready)
          expect(props.name).toBe(info.name)
          expect(props.branch).toBeUndefined()

          yield* svc.remove({ directory: info.directory })
        }),
      { git: true },
    )
  })

  describe("create + remove lifecycle", () => {
    it.instance(
      "create returns worktree info and remove cleans up",
      () =>
        withCreatedWorktree(undefined, ({ info }) =>
          Effect.gen(function* () {
            expect(info.name).toBeDefined()
            expect(info.branch ?? "").toStartWith("redcode/")
            expect(info.directory).toBeDefined()
          }),
        ),
      { git: true },
    )

    it.instance(
      "create returns after setup and fires Event.Ready after bootstrap",
      () =>
        withCreatedWorktree(undefined, ({ info, ready }) =>
          Effect.gen(function* () {
            const svc = yield* Worktree.Service

            expect(info.name).toBeDefined()
            expect(info.branch ?? "").toStartWith("redcode/")

            expect(ready.name).toBe(info.name)
            expect(ready.branch).toBe(info.branch)

            const list = yield* svc.list()
            expect(list).toContainEqual(expect.objectContaining({ name: info.name, branch: info.branch }))
          }),
        ),
      { git: true },
    )

    it.instance(
      "create with custom name",
      () =>
        withCreatedWorktree({ name: "test-workspace" }, ({ info }) =>
          Effect.gen(function* () {
            expect(info.name).toBe("test-workspace")
            expect(info.branch).toBe("redcode/test-workspace")
          }),
        ),
      { git: true },
    )
  })

  describe("retention", () => {
    const ignoreLocalFiles = Effect.fnUntraced(function* (...extra: string[]) {
      const { directory } = yield* TestInstance
      const fs = yield* AppFileSystem.Service
      yield* fs.writeFileString(path.join(directory, ".gitignore"), [".redcode/", ...extra, ""].join("\n"))
      yield* git(directory, ["add", ".gitignore"])
      yield* git(directory, ["commit", "-m", "ignore local files"])
    })

    // 等待初始化写完，避免后台写入把用于保留期检查的旧 mtime 刷新。
    const checkout = Effect.fnUntraced(function* (name: string) {
      const svc = yield* Worktree.Service
      const info = yield* svc.makeWorktreeInfo({ name })
      yield* svc.createAndWait(info)
      return info
    })

    const expireAndReap = Effect.fnUntraced(function* (clean: Worktree.Info, retained?: Worktree.Info) {
      const fs = yield* AppFileSystem.Service
      const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
      yield* fs.utimes(clean.directory, old, old)
      if (retained) yield* fs.utimes(retained.directory, old, old)
      yield* checkout("trigger")
      yield* pollWithTimeout(
        fs.exists(clean.directory).pipe(Effect.map((exists) => (exists ? undefined : true))),
        `${clean.name} was never reaped`,
      )
      // 目录枚举顺序不定。确认另一份副本确实受到保护，而非尚未轮到它。
      if (retained) {
        const svc = yield* Worktree.Service
        expect(yield* svc.removeIfSafe(retained)).toBe(false)
        expect(yield* fs.exists(retained.directory)).toBe(true)
      }
    })

    it.instance(
      "retains ignored plans but reaps disposable caches after the retention window",
      () =>
        Effect.gen(function* () {
          const svc = yield* Worktree.Service
          const fs = yield* AppFileSystem.Service
          yield* ignoreLocalFiles("node_modules/", ".turbo/")
          const kept = yield* checkout("a-ignored")
          const cache = yield* checkout("z-cache")
          const plan = path.join(kept.directory, ".redcode/plans/unfinished.md")
          yield* fs.writeWithDirs(plan, "keep me")
          yield* fs.writeWithDirs(path.join(cache.directory, "node_modules/example/index.js"), "dependency")
          yield* fs.writeWithDirs(path.join(cache.directory, ".turbo/cache/build.log"), "cache")
          yield* fs.ensureDir(path.join(cache.directory, ".redcode/temp"))
          expect(yield* git(kept.directory, ["status", "--porcelain", "-uall"])).toBe("")
          yield* expireAndReap(cache, kept)
          expect(yield* fs.readFileString(plan)).toBe("keep me")
          expect((yield* svc.list()).some((entry) => entry.branch === kept.branch)).toBe(true)
          yield* svc.remove({ directory: kept.directory })
          expect(yield* fs.exists(kept.directory)).toBe(false)
        }),
      { git: true },
    )

    it.instance(
      "does not treat an uninspected submodule as safe for automatic removal",
      () =>
        Effect.gen(function* () {
          const { directory } = yield* TestInstance
          const svc = yield* Worktree.Service
          const fs = yield* AppFileSystem.Service
          yield* ignoreLocalFiles()
          const head = (yield* git(directory, ["rev-parse", "HEAD"])).trim()
          yield* git(directory, ["update-index", "--add", "--cacheinfo", `160000,${head},vendor`])
          yield* git(directory, ["commit", "-m", "gitlink"])
          const info = yield* checkout("nested-work")
          const local = path.join(info.directory, "vendor", "local.txt")
          yield* fs.writeWithDirs(local, "local changes")
          expect(yield* svc.removeIfSafe(info)).toBe(false)
          expect(yield* fs.readFileString(local)).toBe("local changes")
          yield* svc.remove(info)
        }),
      { git: true },
    )

    it.instance(
      "keeps ignored outputs and edited project templates even when Git reports a clean worktree",
      () =>
        Effect.gen(function* () {
          const { directory } = yield* TestInstance
          const svc = yield* Worktree.Service
          const fs = yield* AppFileSystem.Service
          // 用仓库自己的换行设置检出和查询。强制 LF 会把未改过的 CRLF 文件报告为修改。
          yield* git(directory, ["config", "core.autocrlf", "true"])
          yield* ignoreLocalFiles(".redspace/", "outputs/")
          const info = yield* checkout("local-outputs")
          for (const name of [
            ".redspace/temp/result.png",
            ".redspace/plans/plan.md",
            ".redcode/temp/a.png",
            ".redcode/RedSpace.md",
            ".redspace/RedSpace.md",
            ".redcode/MEMORY.md",
            ".redcode/docs/README.md",
            ".redcode/package.json",
            ".redcode/package-lock.json",
            "outputs/local report.html",
          ]) {
            const file = path.join(info.directory, name)
            const original = yield* fs.readFileStringSafe(file)
            yield* fs.writeWithDirs(file, "local work")
            expect(yield* git(info.directory, ["status", "--porcelain", "-uall"])).toBe("")
            expect(yield* svc.removeIfSafe(info)).toBe(false)
            expect(yield* fs.readFileString(file)).toBe("local work")
            if (original === undefined) yield* fs.remove(file)
            else yield* fs.writeFileString(file, original)
          }
          const manifest = path.join(info.directory, ".redcode/package.json")
          const dependencies = { "@opencode-ai/plugin": "1.0.0" }
          yield* fs.writeWithDirs(path.join(info.directory, ".redcode/package-lock.json"), "{}")
          yield* fs.writeWithDirs(manifest, JSON.stringify({ dependencies, scripts: { check: "bun check" } }))
          expect(yield* svc.removeIfSafe(info)).toBe(false)
          yield* fs.writeFileString(manifest, JSON.stringify({ dependencies }))
          yield* fs.writeWithDirs(path.join(info.directory, ".redcode/RedSpace.md"), "# RedSpace\n\n## 技术交接\n")
          yield* fs.writeWithDirs(path.join(info.directory, ".redspace/RedSpace.md"), "# RedSpace\n\n## 我是谁\n\n## 技术交接\n")
          expect(yield* svc.removeIfSafe(info)).toBe(true)
          expect(yield* fs.exists(info.directory)).toBe(false)
        }),
      { git: true },
    )

    it.instance(
      "keeps active sessions and locked worktrees until the checks clear",
      () =>
        Effect.gen(function* () {
          const test = yield* TestInstance
          const svc = yield* Worktree.Service
          const fs = yield* AppFileSystem.Service
          const statuses = yield* SessionStatus.Service
          const info = yield* svc.makeWorktreeInfo({ name: "active" })
          const ctx = yield* svc.createAndWait(info)
          const sessionID = SessionID.make("ses_worktree")
          const nested = path.join(info.directory, "src")
          yield* fs.ensureDir(nested)
          for (const [directory, status] of [
            [info.directory, { type: "busy" }],
            [nested, { type: "retry", attempt: 1, message: "waiting", next: 1 }],
          ] as const) {
            const provide = Effect.provideService(InstanceRef, { ...ctx, directory })
            yield* statuses.set(sessionID, status).pipe(provide)
            expect(yield* svc.removeIfSafe(info)).toBe(false)
            yield* statuses.set(sessionID, { type: "idle" }).pipe(provide)
          }
          yield* git(test.directory, ["worktree", "lock", info.directory])
          expect(Exit.isFailure(yield* Effect.exit(svc.removeIfSafe(info)))).toBe(true)
          expect(yield* fs.exists(info.directory)).toBe(true)
          yield* git(test.directory, ["worktree", "unlock", info.directory])
          expect(yield* svc.removeIfSafe(info)).toBe(true)
          expect(yield* fs.exists(info.directory)).toBe(false)
          expect(
            (yield* gitResult(test.directory, ["show-ref", "--verify", "--quiet", `refs/heads/${info.branch}`]))
              .code,
          ).toBe(1)
        }),
      { git: true },
    )

    it.instance(
      "leaves unregistered managed directories for explicit removal",
      () =>
        Effect.gen(function* () {
          const svc = yield* Worktree.Service
          const fs = yield* AppFileSystem.Service
          const info = yield* svc.makeWorktreeInfo({ name: "unregistered" })
          const file = path.join(info.directory, "result.txt")
          yield* fs.writeWithDirs(file, "unfinished")
          expect(yield* svc.removeIfSafe(info)).toBe(false)
          expect(yield* fs.readFileString(file)).toBe("unfinished")
          expect(yield* svc.remove(info)).toBe(true)
          expect(yield* fs.exists(info.directory)).toBe(false)
        }),
      { git: true },
    )

    it.instance(
      "reaps worktrees older than the retention window",
      () =>
        Effect.gen(function* () {
          yield* ignoreLocalFiles()
          yield* expireAndReap(yield* checkout("stale-one"))
        }),
      { git: true },
    )

    it.instance(
      "keeps worktrees inside the retention window",
      () =>
        Effect.gen(function* () {
          const svc = yield* Worktree.Service
          const fs = yield* AppFileSystem.Service

          const fresh = yield* svc.create({ name: "fresh-two" })
          yield* svc.create({ name: "fresh-three" })

          expect(yield* fs.exists(fresh.directory)).toBe(true)
        }),
      { git: true },
    )

    it.instance(
      "keeps dirty worktrees out of automatic reap",
      () =>
        Effect.gen(function* () {
          const svc = yield* Worktree.Service
          const fs = yield* AppFileSystem.Service
          yield* ignoreLocalFiles()
          const clean = yield* checkout("stale-clean-signal")
          const dirty = yield* checkout("stale-dirty")
          yield* fs.writeFileString(path.join(dirty.directory, "dirty.txt"), "keep\n")
          yield* expireAndReap(clean, dirty)
          yield* svc.remove({ directory: dirty.directory })
        }),
      { git: true },
    )

    it.instance(
      "keeps worktrees whose HEAD is unique to their branch",
      () =>
        Effect.gen(function* () {
          const test = yield* TestInstance
          const svc = yield* Worktree.Service
          const fs = yield* AppFileSystem.Service
          yield* ignoreLocalFiles()
          const clean = yield* checkout("stale-ref-signal")
          const unique = yield* checkout("stale-unique")
          yield* fs.writeFileString(path.join(unique.directory, "unique.txt"), "unique\n")
          yield* git(unique.directory, ["add", "unique.txt"])
          yield* git(unique.directory, ["commit", "-m", "unique worktree commit"])

          yield* expireAndReap(clean, unique)
          const branch = yield* gitResult(test.directory, [
            "show-ref",
            "--verify",
            "--quiet",
            `refs/heads/${unique.branch}`,
          ])
          expect(branch.code).toBe(0)
          yield* svc.remove({ directory: unique.directory })
        }),
      { git: true },
    )
  })
  describe("createFromInfo", () => {
    wintest(
      "creates git worktree and boots asynchronously",
      () =>
        Effect.gen(function* () {
          const test = yield* TestInstance
          const svc = yield* Worktree.Service
          const info = yield* svc.makeWorktreeInfo({ name: "from-info-test" })
          const ready = yield* waitReady().pipe(Effect.forkScoped)
          yield* svc.createFromInfo(info)

          const list = yield* git(test.directory, ["worktree", "list", "--porcelain"])
          const normalizedList = list.replace(/\\/g, "/")
          const normalizedDir = info.directory.replace(/\\/g, "/")
          expect(normalizedList).toContain(normalizedDir)

          yield* Fiber.join(ready)
          yield* removeCreatedWorktree(info.directory)
        }),
      { git: true },
    )
  })

  describe("list", () => {
    it.instance(
      "uses parent folder name when worktree basename matches the primary worktree",
      () =>
        Effect.gen(function* () {
          const test = yield* TestInstance
          const fs = yield* AppFileSystem.Service
          const svc = yield* Worktree.Service
          const parent = path.join(path.dirname(test.directory), `${path.basename(test.directory)}-parent`)
          const target = path.join(parent, path.basename(test.directory))
          const branch = `same-basename-list-${Date.now()}`

          yield* fs.ensureDir(parent)
          yield* git(test.directory, ["worktree", "add", "-b", branch, target])

          const list = yield* svc.list()
          const directory = yield* fs.realPath(target).pipe(Effect.catch(() => Effect.succeed(target)))

          expect(list.map((item) => ({ ...item, directory: normalize(item.directory) }))).toContainEqual({
            name: path.basename(parent),
            branch,
            directory: normalize(directory),
          })

          yield* git(test.directory, ["worktree", "remove", "--force", target])
          yield* git(test.directory, ["branch", "-D", branch])
        }),
      { git: true },
    )
  })

  describe("remove edge cases", () => {
    it.instance(
      "remove non-existent directory succeeds silently",
      () =>
        Effect.gen(function* () {
          const svc = yield* Worktree.Service
          const info = yield* svc.makeWorktreeInfo({ name: "does-not-exist" })
          const managedRoot = realpathSync.native(path.dirname(info.directory))
          const ok = yield* svc.remove({ directory: path.join(managedRoot, info.name) })
          expect(ok).toBe(true)
        }),
      { git: true },
    )

    it.instance("fails with NotGitError for non-git directories", () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const svc = yield* Worktree.Service
        const exit = yield* Effect.exit(svc.remove({ directory: path.join(test.directory, "fake") }))

        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
          const error = Cause.squash(exit.cause)
          expect(error).toBeInstanceOf(Worktree.NotGitError)
          if (error instanceof Worktree.NotGitError) expect(error._tag).toBe("WorktreeNotGitError")
        }
      }),
    )
  })
})
