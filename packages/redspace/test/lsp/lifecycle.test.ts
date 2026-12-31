import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import path from "path"
import { Effect, Fiber, Layer } from "effect"
import * as TestClock from "effect/testing/TestClock"
import { disposeInstance } from "@/effect/instance-registry"
import { spawn } from "@/lsp/launch"
import { LSP } from "@/lsp/lsp"
import { Config } from "@/config/config"
import * as LSPServer from "@/lsp/server"
import { Process } from "@/util/process"
import { CrossSpawnSpawner } from "@redcode-ai/core/cross-spawn-spawner"
import { provideTmpdirInstance, TestInstance, inDirectory } from "../fixture/fixture"
import { awaitWithTimeout, pollWithTimeout, testEffect } from "../lib/effect"

const it = testEffect(Layer.mergeAll(LSP.defaultLayer, Config.defaultLayer, CrossSpawnSpawner.defaultLayer))
const fakeServer = path.join(__dirname, "../fixture/lsp/fake-lsp-server.js")
const typescriptProject = {
  config: { lsp: { eslint: { disabled: true }, oxlint: { disabled: true }, biome: { disabled: true } } },
  files: { "index.ts": "export const x = 1" },
} as const

describe("LSP service lifecycle", () => {
  let spawnSpy: ReturnType<typeof spyOn>

  beforeEach(() => {
    spawnSpy = spyOn(LSPServer.Typescript, "spawn").mockResolvedValue(undefined)
  })

  afterEach(() => {
    spawnSpy.mockRestore()
  })

  for (const phase of ["spawn", "initialize", "ready"] as const) {
    it.live(`disposal stops the shared server during ${phase}`, inDirectory(function* (dir) {
      const lsp = yield* LSP.Service
      expect(yield* lsp.runtimeStats).toEqual({ connected: 0, starting: 0, broken: 0 })
      const file = path.join(dir, "test.ts")
      yield* Effect.promise(() => Bun.write(file, "export const x = 1"))
      const child = spawn(
        process.execPath,
        phase === "initialize"
          ? ["-e", 'process.stdin.once("data", () => process.stderr.write("init")); setInterval(() => {}, 1000)']
          : [fakeServer],
      )
      yield* Effect.addFinalizer(() => Effect.promise(() => Process.stop(child)))
      const started = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      if (phase === "initialize") child.stderr.once("data", () => started.resolve())
      spawnSpy.mockImplementation(async () => {
        if (phase === "spawn") {
          started.resolve()
          await release.promise
        }
        return { process: child }
      })
      const requests = yield* Effect.forkScoped(
        Effect.all([lsp.touchFile(file), lsp.touchFile(file)], { concurrency: "unbounded" }),
      )
      if (phase === "ready") {
        yield* awaitWithTimeout(Fiber.join(requests), "server never initialized", "5 seconds")
        expect(yield* lsp.status()).toHaveLength(1)
        expect(yield* lsp.runtimeStats).toMatchObject({ connected: 1, starting: 0 })
      } else {
        yield* awaitWithTimeout(Effect.promise(() => started.promise), `never reached ${phase}`, "5 seconds")
        expect(yield* lsp.runtimeStats).toMatchObject({ connected: 0, starting: 1 })
      }
      yield* Effect.promise(() => disposeInstance(dir))
      expect(yield* lsp.runtimeStats).toEqual({ connected: 0, starting: 0, broken: 0 })
      release.resolve()
      yield* awaitWithTimeout(Effect.promise(() => child.exited), `server survived disposal during ${phase}`)
      yield* awaitWithTimeout(Fiber.join(requests), "requests stuck after disposal")
      expect(spawnSpy).toHaveBeenCalledTimes(1)
    }, { config: typescriptProject.config }))
  }

  it.instance(
    "TypeScript borrows span active RPCs; observations and sync-only edits never start an idle server",
    () =>
      Effect.gen(function* () {
        const { directory } = yield* TestInstance
        const file = path.join(directory, "index.ts")
        const lsp = yield* LSP.Service
        const children: ReturnType<typeof spawn>[] = []
        const pending = Promise.withResolvers<void>()
        spawnSpy.mockImplementation(async () => {
          const child = spawn(process.execPath, [fakeServer, "--hold-hover"])
          child.stderr.once("data", () => pending.resolve())
          children.push(child)
          return { process: child }
        })
        yield* lsp.touchFile(file, "sync")
        expect(yield* lsp.hasClients(file)).toBe(true)
        expect(children).toHaveLength(0)
        yield* Effect.all([lsp.touchFile(file), lsp.touchFile(file)], { concurrency: "unbounded" })
        expect(children).toHaveLength(1)
        yield* TestClock.adjust("119 seconds")
        const hover = yield* Effect.forkScoped(lsp.hover({ file, line: 0, character: 0 }))
        yield* Effect.promise(() => pending.promise)
        yield* TestClock.adjust("3 minutes")
        expect(yield* lsp.status()).toHaveLength(1)
        yield* lsp.workspaceSymbol("release hover")
        expect(yield* Fiber.join(hover)).toEqual([{ contents: "still connected" }])
        yield* TestClock.adjust("119 seconds")
        expect(yield* lsp.runtimeStats).toMatchObject({ connected: 1 })
        expect(yield* lsp.status()).toHaveLength(1)
        expect(yield* lsp.diagnostics()).toEqual({})
        yield* TestClock.adjust("1 second")
        yield* Effect.promise(() => children[0].exited)
        expect(yield* lsp.status()).toEqual([])
        expect(yield* lsp.runtimeStats).toEqual({ connected: 0, starting: 0, broken: 0 })
        yield* lsp.touchFile(file, "sync")
        yield* lsp.workspaceSymbol("no cold start")
        expect(children).toHaveLength(1)
        yield* lsp.references({ file, line: 0, character: 0 })
        expect(children).toHaveLength(2)
        expect(yield* lsp.status()).toHaveLength(1)
      }).pipe(Effect.provide(TestClock.layer()), (check) => awaitWithTimeout(check, "idle lifecycle stalled", "10 seconds")),
    typescriptProject,
  )

  it.instance("a crashed TypeScript process leaves no stale connection and the next request restarts it", function* () {
    const file = path.join((yield* TestInstance).directory, "index.ts")
    const lsp = yield* LSP.Service
    const first = spawn(process.execPath, [fakeServer])
    spawnSpy.mockResolvedValueOnce({ process: first })
    spawnSpy.mockImplementation(async () => ({ process: spawn(process.execPath, [fakeServer]) }))
    yield* lsp.touchFile(file)
    expect(yield* lsp.status()).toHaveLength(1)
    yield* Config.use.update({ lsp: { pyright: { disabled: true } } })
    expect(yield* lsp.status()).toHaveLength(1)
    yield* lsp.touchFile(file)
    expect(spawnSpy).toHaveBeenCalledTimes(1)
    yield* Effect.promise(() => Process.stop(first))
    yield* pollWithTimeout(
      lsp.status().pipe(Effect.map((rows) => rows.length === 0 ? true : undefined)),
      "disconnected server is still listed",
    )
    yield* lsp.touchFile(file)
    expect(spawnSpy).toHaveBeenCalledTimes(2)
    expect(yield* lsp.status()).toHaveLength(1)
  }, typescriptProject)

  it.instance("a failed server retries on demand without restarting its neighbors", () =>
    Effect.gen(function* () {
      const lsp = yield* LSP.Service
      const file = path.join((yield* TestInstance).directory, "index.ts")
      spawnSpy.mockRejectedValueOnce(new Error("temporarily unavailable"))
      yield* lsp.touchFile(file)
      expect((yield* lsp.runtimeStats).broken).toBe(1)
      yield* lsp.touchFile(file)
      expect(yield* lsp.hasClients(file)).toBe(false)
      yield* TestClock.adjust("30 seconds")
      yield* lsp.touchFile(file, "sync")
      expect(yield* lsp.hasClients(file)).toBe(true)
      expect(spawnSpy).toHaveBeenCalledTimes(1)
      spawnSpy.mockImplementation(async () => ({ process: spawn(process.execPath, [fakeServer]) }))
      yield* Effect.all([lsp.touchFile(file), lsp.touchFile(file)], { concurrency: 2 })
      expect(spawnSpy).toHaveBeenCalledTimes(2)
      expect(yield* lsp.runtimeStats).toEqual({ connected: 1, starting: 0, broken: 0 })
      yield* Config.use.update({ lsp: { typescript: { disabled: true } } })
      expect(yield* lsp.status()).toEqual([])
    }).pipe(Effect.provide(TestClock.layer())), typescriptProject)

  it.live("repeated init leaves queries empty when LSP is unset", inDirectory(function* (dir) {
    const lsp = yield* LSP.Service
    yield* lsp.init()
    yield* lsp.init()
    const pos = { file: path.join(dir, "nonexistent.ts"), line: 0, character: 0 }
    expect(yield* lsp.hasClients(path.join(dir, "test.ts"))).toBe(false)
    expect(yield* lsp.status()).toEqual([])
    expect(yield* lsp.diagnostics()).toEqual({})
    expect(yield* lsp.workspaceSymbol("test")).toEqual([])
    expect(yield* lsp.definition(pos)).toEqual([])
    expect(yield* lsp.references(pos)).toEqual([])
  }))

  it.live("enabled LSP accepts TypeScript files only within the instance", inDirectory(function* (dir) {
    const lsp = yield* LSP.Service
    expect(yield* lsp.hasClients(path.join(dir, "test.ts"))).toBe(true)
    expect(yield* lsp.hasClients(path.join(dir, "..", "outside.ts"))).toBe(false)
  }, { config: { lsp: true } }))

  it.live("hasClients() keeps built-in LSPs when config object is provided", () =>
    provideTmpdirInstance(
      (dir) =>
        LSP.Service.use((lsp) =>
          Effect.gen(function* () {
            expect(yield* lsp.hasClients(path.join(dir, "test.ts"))).toBe(true)
          }),
        ),
      { config: { lsp: { eslint: { disabled: true } } } },
    ),
  )
})

describe("LSP.Diagnostic", () => {
  test("pretty() formats error diagnostic", () => {
    const result = LSP.Diagnostic.pretty({
      range: { start: { line: 9, character: 4 }, end: { line: 9, character: 10 } },
      message: "Type 'string' is not assignable to type 'number'", severity: 1,
    } as any)
    expect(result).toBe("ERROR [10:5] Type 'string' is not assignable to type 'number'")
  })

  test("pretty() formats warning diagnostic", () => {
    const result = LSP.Diagnostic.pretty({
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
      message: "Unused variable", severity: 2,
    } as any)
    expect(result).toBe("WARN [1:1] Unused variable")
  })

  test("pretty() defaults to ERROR when no severity", () => {
    const result = LSP.Diagnostic.pretty({
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
      message: "Something wrong",
    } as any)
    expect(result).toBe("ERROR [1:1] Something wrong")
  })
})
