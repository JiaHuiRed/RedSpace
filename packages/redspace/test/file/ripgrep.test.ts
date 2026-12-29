import { describe, expect } from "bun:test"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { Deferred, Effect, Fiber, Layer, Sink } from "effect"
import * as TestClock from "effect/testing/TestClock"
import { FetchHttpClient } from "effect/http"
import { ChildProcessSpawner } from "effect/process"
import * as Stream from "effect/Stream"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { Ripgrep } from "../../src/file/ripgrep"
import { testEffect } from "../lib/effect"

const it = testEffect(Ripgrep.defaultLayer)

const tmpdir = (init?: (dir: string) => Effect.Effect<void>) =>
  Effect.acquireRelease(
    Effect.promise(async () => fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "redcode-test-")))),
    (dir) =>
      Effect.promise(() =>
        fs.rm(dir, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 100,
        }),
      ).pipe(Effect.ignore),
  ).pipe(Effect.tap((dir) => init?.(dir) ?? Effect.void))

const write = (file: string, data: string) => Effect.promise(() => Bun.write(file, data))
const mkdir = (dir: string) => Effect.promise(() => fs.mkdir(dir, { recursive: true }))
const collectFiles = (input: Ripgrep.FilesInput) =>
  Ripgrep.Service.use((rg) =>
    rg.files(input).pipe(
      Stream.runCollect,
      Effect.map((c) => [...c]),
    ),
  )

// Emit one path per pull and track the process scope independently of the reader.
function trackedFiles(stdout?: Stream.Stream<Uint8Array>, signal?: "SIGTERM") {
  const stats = { opened: 0, closed: 0, reads: 0 }
  const spawner = ChildProcessSpawner.make(() =>
    Effect.gen(function* () {
      stats.opened++
      yield* Effect.addFinalizer(() => Effect.sync(() => stats.closed++))
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(2),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        exitStatus: signal
          ? Effect.succeed({ _tag: "Signaled", signal })
          : Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
        isRunning: Effect.succeed(true),
        kill: () => Effect.void,
        stdin: Sink.drain,
        stdout: stdout ?? Stream.range(1, 2048, 1).pipe(
          Stream.map((n) => {
            stats.reads++
            return Buffer.from(`./file-${n}.txt\n`)
          }),
        ),
        stderr: signal ? Stream.make(Buffer.from("interrupted")) : Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      })
    }),
  )
  const layer = Ripgrep.layer.pipe(
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(AppFileSystem.defaultLayer),
    Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
    Layer.fresh,
  )
  return { stats, layer }
}

const withRipgrepConfig = <A, E, R>(value: string, effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const prev = process.env["RIPGREP_CONFIG_PATH"]
      process.env["RIPGREP_CONFIG_PATH"] = value
      return prev
    }),
    () => effect,
    (prev) =>
      Effect.sync(() => {
        if (prev === undefined) delete process.env["RIPGREP_CONFIG_PATH"]
        else process.env["RIPGREP_CONFIG_PATH"] = prev
      }),
  )

describe("file.ripgrep", () => {
  it.effect("signals are not empty successful scans, even when rg emitted no matches", () =>
    Effect.gen(function* () {
      const { stats, layer } = trackedFiles(Stream.empty, "SIGTERM")
      const cwd = process.cwd()
      const files = yield* collectFiles({ cwd }).pipe(Effect.provide(layer), Effect.flip)
      const search = yield* Ripgrep.use.search({ cwd, pattern: "test" }).pipe(Effect.provide(layer), Effect.flip)
      for (const err of [files, search]) {
        expect(err).toMatchObject({ name: "RipgrepError", signal: "SIGTERM" })
        expect(err.message).toContain("SIGTERM: interrupted")
      }
      expect(stats.closed).toBe(2)
    }),
  )

  it.live("defaults to include hidden", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdir((dir) =>
        Effect.gen(function* () {
          yield* write(path.join(dir, "visible.txt"), "hello")
          yield* mkdir(path.join(dir, ".redcode"))
          yield* write(path.join(dir, ".redcode", "thing.json"), "{}")
        }),
      )

      const files = yield* collectFiles({ cwd: dir })
      expect(files.includes("visible.txt")).toBe(true)
      expect(files.includes(path.join(".redcode", "thing.json"))).toBe(true)
    }),
  )

  it.live("hidden false excludes hidden", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdir((dir) =>
        Effect.gen(function* () {
          yield* write(path.join(dir, "visible.txt"), "hello")
          yield* mkdir(path.join(dir, ".redcode"))
          yield* write(path.join(dir, ".redcode", "thing.json"), "{}")
        }),
      )

      const files = yield* collectFiles({ cwd: dir, hidden: false })
      expect(files.includes("visible.txt")).toBe(true)
      expect(files.includes(path.join(".redcode", "thing.json"))).toBe(false)
    }),
  )

  it.live("search returns empty when nothing matches", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdir((dir) => write(path.join(dir, "match.ts"), "const value = 'other'\n"))

      const result = yield* Ripgrep.use.search({ cwd: dir, pattern: "needle" })
      expect(result.partial).toBe(false)
      expect(result.items).toEqual([])
    }),
  )

  it.effect("a slow scan keeps completed hits, marks partial coverage and closes the child scope", () =>
    Effect.gen(function* () {
      const paused = yield* Deferred.make<void>()
      const hit: Ripgrep.Match = {
        type: "match",
        data: {
          path: { text: "./a.ts" },
          lines: { text: "draw()\n" },
          line_number: 1,
          absolute_offset: 0,
          submatches: [],
        },
      }
      const { stats, layer } = trackedFiles(
        Stream.make(Buffer.from(JSON.stringify(hit) + "\n")).pipe(
          Stream.concat(Stream.fromEffectDrain(Deferred.succeed(paused, undefined))),
          Stream.concat(Stream.never),
        ),
      )
      const pending = yield* Ripgrep.use.search({
        cwd: process.cwd(),
        pattern: "draw",
        budget: { recordBytes: 1024, totalBytes: 4096, maxDurationMs: 10_000 },
      }).pipe(Effect.provide(layer), Effect.forkChild)
      yield* Deferred.await(paused)
      yield* TestClock.adjust("10 seconds")
      const result = yield* Fiber.join(pending)
      expect(result).toMatchObject({ partial: true, timedOut: true, capped: false })
      expect(result.items.map((item) => item.path.text)).toEqual(["a.ts"])
      expect(stats.closed).toBe(1)
    }),
  )

  it.live("keeps partial matches when a second target is missing, including budgeted searches", () =>
    Effect.gen(function* () {
      const cwd = yield* tmpdir((dir) => write(path.join(dir, "match.txt"), "needle\n"))
      const input = { cwd, pattern: "needle", file: ["match.txt", "missing.txt"] }
      const result = yield* Ripgrep.use.search(input)
      expect(result.partial).toBe(true)
      expect(result.items.map((item) => item.path.text)).toEqual(["match.txt"])

      const limited = yield* Ripgrep.use.search({ ...input, budget: { recordBytes: 1024, totalBytes: 1 } })
      expect(limited.partial).toBe(true)
      expect(limited.byteLimit).toBe(true)
      expect(limited.items).toEqual([])
    }),
  )

  it.live("bounds diagnostics for a long invalid pattern", () =>
    Effect.gen(function* () {
      const cwd = yield* tmpdir()
      const failure = yield* Ripgrep.use.search({ cwd, pattern: "(" + "x".repeat(8192) }).pipe(Effect.flip)
      expect(failure.name).toBe("RipgrepError")
      expect(Buffer.byteLength(failure.message)).toBeLessThanOrEqual(4096)
    }),
  )

  it.live("search returns match metadata with normalized path", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdir((dir) =>
        Effect.gen(function* () {
          yield* mkdir(path.join(dir, "src"))
          yield* write(path.join(dir, "src", "match.ts"), "const needle = 1\n")
        }),
      )

      const result = yield* Ripgrep.use.search({ cwd: dir, pattern: "needle" })
      expect(result.partial).toBe(false)
      expect(result.items).toHaveLength(1)
      expect(result.items[0]?.path.text).toBe(path.join("src", "match.ts"))
      expect(result.items[0]?.line_number).toBe(1)
      expect(result.items[0]?.lines.text).toContain("needle")
    }),
  )

  it.live("keeps bounded context out of the match count and normalizes its path", () =>
    Effect.gen(function* () {
      const cwd = yield* tmpdir((dir) => write(path.join(dir, "near.ts"), "one\r\nhit\r\nthree\r\nhit\r\nfive"))
      const result = yield* Ripgrep.use.search({
        cwd, pattern: "hit", context: 1, maxMatches: 2, budget: { recordBytes: 1024, totalBytes: 8192 },
      })
      expect(result.items.map((item) => item.line_number)).toEqual([2, 4])
      expect(result.capped).toBe(false)
      expect(result.context?.get("near.ts")?.get(3)?.trimEnd()).toBe("three")
      expect(result.context?.get("near.ts")?.get(5)).toBe("five")
      const plain = yield* Ripgrep.use.search({ cwd, pattern: "hit" })
      expect(plain.context).toBeUndefined()
    }),
  )

  // 260728 Karina maxMatches 封顶：此前 search 无条件把全部命中收进内存，调用方转头截断到 100 条。
  // 注意实现上不能用 Stream.take 提前终止 —— 那样 rg 会阻塞在写满的管道上不退出，exitCode 永不返回，
  // 所以这里也顺带确认 capped 的情况下整个调用仍能正常返回。
  it.live("search caps collected matches at maxMatches", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdir((dir) => write(path.join(dir, "many.ts"), "const needle = 1\n".repeat(200)))

      const capped = yield* Ripgrep.use.search({ cwd: dir, pattern: "needle", maxMatches: 10 })
      expect(capped.items).toHaveLength(10)
      expect(capped.capped).toBe(true)
      expect(capped.partial).toBe(false)

      const full = yield* Ripgrep.use.search({ cwd: dir, pattern: "needle" })
      expect(full.items).toHaveLength(200)
      expect(full.capped).toBe(false)
    }),
  )

  it.live("drains stdout when the byte budget fills before the match count", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdir((dir) => write(path.join(dir, "many.txt"), "needle\n".repeat(10_000)))
      const result = yield* Ripgrep.use.search({
        cwd: dir,
        pattern: "needle",
        budget: { recordBytes: 1024, totalBytes: 2048 },
      })
      expect(result.byteLimit).toBe(true)
      expect(result.capped).toBe(false)
      expect(result.items.length).toBeGreaterThan(0)
      expect(result.items.length).toBeLessThan(20)
    }),
  )

  it.live("search does not flag capped when matches fit exactly", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdir((dir) => write(path.join(dir, "few.ts"), "const needle = 1\n".repeat(5)))

      const result = yield* Ripgrep.use.search({ cwd: dir, pattern: "needle", maxMatches: 5 })
      expect(result.items).toHaveLength(5)
      expect(result.capped).toBe(false)
    }),
  )

  it.live("search returns matched rows with glob filter", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdir((dir) =>
        Effect.gen(function* () {
          yield* write(path.join(dir, "match.ts"), "const value = 'needle'\n")
          yield* write(path.join(dir, "skip.txt"), "const value = 'other'\n")
        }),
      )

      const result = yield* Ripgrep.use.search({ cwd: dir, pattern: "needle", glob: ["*.ts"] })
      expect(result.partial).toBe(false)
      expect(result.items).toHaveLength(1)
      expect(result.items[0]?.path.text).toContain("match.ts")
      expect(result.items[0]?.lines.text).toContain("needle")
    }),
  )

  it.live("search supports explicit file targets", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdir((dir) =>
        Effect.gen(function* () {
          yield* write(path.join(dir, "match.ts"), "const value = 'needle'\n")
          yield* write(path.join(dir, "skip.ts"), "const value = 'needle'\n")
        }),
      )

      const file = path.join(dir, "match.ts")
      const result = yield* Ripgrep.use.search({ cwd: dir, pattern: "needle", file: [file] })
      expect(result.partial).toBe(false)
      expect(result.items).toHaveLength(1)
      expect(result.items[0]?.path.text).toBe(file)
    }),
  )

  it.live("files returns empty when glob matches no files", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdir((dir) =>
        Effect.gen(function* () {
          yield* mkdir(path.join(dir, "packages", "console"))
          yield* write(path.join(dir, "packages", "console", "package.json"), "{}")
        }),
      )

      const files = yield* collectFiles({ cwd: dir, glob: ["packages/*"] })
      expect(files).toEqual([])
    }),
  )

  it.live("files returns stream of filenames", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdir((dir) =>
        Effect.gen(function* () {
          yield* write(path.join(dir, "a.txt"), "hello")
          yield* write(path.join(dir, "b.txt"), "world")
        }),
      )

      const files = yield* collectFiles({ cwd: dir }).pipe(Effect.map((files) => files.sort()))
      expect(files).toEqual(["a.txt", "b.txt"])
    }),
  )

  it.live("exact file visibility respects ignores, literal names and full path boundaries", () =>
    Effect.gen(function* () {
      const cwd = yield* tmpdir()
      yield* write(path.join(cwd, ".ignore"), "hidden.ts\n")
      yield* write(path.join(cwd, "hidden.ts"), "")
      yield* write(path.join(cwd, "visible[1].ts"), "")
      yield* mkdir(path.join(cwd, "nested"))
      yield* write(path.join(cwd, "nested", "other.ts"), "")
      if (process.platform !== "win32") yield* write(path.join(cwd, "odd\nother.ts"), "")
      const exact = path.join("nested", "other.ts")
      expect(yield* collectFiles({ cwd, exact })).toEqual([exact])
      expect(yield* collectFiles({ cwd, exact: "other.ts" })).toEqual([])
      expect(yield* collectFiles({ cwd, exact: "hidden.ts" })).toEqual([])
      expect(yield* collectFiles({ cwd, exact: "visible[1].ts" })).toEqual(["visible[1].ts"])
    }),
  )

  it.live("files follows downstream demand, releases early and does not drop paths", () =>
    Effect.gen(function* () {
      const cwd = yield* tmpdir()
      const { stats, layer } = trackedFiles()
      const first = yield* Ripgrep.Service.use((rg) => rg.files({ cwd }).pipe(Stream.take(1), Stream.runCollect)).pipe(
        Effect.provide(layer),
      )
      expect(stats.opened).toBe(1)
      expect(first).toEqual(["file-1.txt"])
      expect(stats.closed).toBe(1)
      expect(stats.reads).toBe(1)

      const all = yield* collectFiles({ cwd }).pipe(Effect.provide(layer))
      expect(all).toEqual(Array.from({ length: 2048 }, (_, i) => `file-${i + 1}.txt`))
      expect(stats.closed).toBe(2)
    }),
  )

  it.live("files skips pre-cancelled spawns and releases the handle when cancelled mid-stream", () =>
    Effect.gen(function* () {
      const cwd = yield* tmpdir()
      const { stats, layer } = trackedFiles()
      const reason = new Error("cancelled by caller")
      const cancelled = yield* collectFiles({ cwd, signal: AbortSignal.abort(reason) }).pipe(
        Effect.provide(layer),
        Effect.exit,
      )
      expect(stats.opened).toBe(0)
      expect(cancelled._tag).toBe("Failure")
      const search = yield* Ripgrep.use.search({ cwd, pattern: "test", signal: AbortSignal.abort(reason) }).pipe(
        Effect.provide(layer),
        Effect.flip,
      )
      expect(search).toBe(reason)
      expect(stats.opened).toBe(0)

      const controller = new AbortController()
      const stopped = yield* Ripgrep.Service.use((rg) =>
        rg.files({ cwd, signal: controller.signal }).pipe(
          Stream.tap(() => Effect.sync(() => controller.abort(reason))),
          Stream.runDrain,
        ),
      ).pipe(Effect.provide(layer), Effect.flip)
      expect(stopped).toBe(reason)
      expect(stats.opened).toBe(1)
      expect(stats.closed).toBe(1)
      expect(stats.reads).toBeLessThan(2048)
    }),
  )

  it.live("files bounds diagnostics for a long invalid glob", () =>
    Effect.gen(function* () {
      const cwd = yield* tmpdir()
      for (const glob of ["[" + "x".repeat(8192), "[x" + "汉".repeat(2048)]) {
        const failure = yield* collectFiles({ cwd, glob: [glob] }).pipe(Effect.flip)
        expect(failure.name).toBe("RipgrepError")
        expect(Buffer.byteLength(failure.message)).toBeLessThanOrEqual(4096)
        expect(failure.message).not.toContain("\uFFFD")
      }
    }),
  )

  it.live("files respects glob filter", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdir((dir) =>
        Effect.gen(function* () {
          yield* write(path.join(dir, "keep.ts"), "yes")
          yield* write(path.join(dir, "skip.txt"), "no")
        }),
      )

      const files = yield* collectFiles({ cwd: dir, glob: ["*.ts"] })
      expect(files).toEqual(["keep.ts"])
    }),
  )

  it.live("files dies on nonexistent directory", () =>
    Effect.gen(function* () {
      const exit = yield* Ripgrep.Service.use((rg) =>
        rg.files({ cwd: "/tmp/nonexistent-dir-12345" }).pipe(Stream.runCollect),
      ).pipe(Effect.exit)
      expect(exit._tag).toBe("Failure")
    }),
  )

  it.live("ignores RIPGREP_CONFIG_PATH when searching files", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdir((dir) => write(path.join(dir, "match.ts"), "const needle = 1\n"))

      const result = yield* withRipgrepConfig(
        path.join(dir, "missing-ripgreprc"),
        Ripgrep.use.search({ cwd: dir, pattern: "needle" }),
      )
      expect(result.items).toHaveLength(1)
    }),
  )

})
