import { describe, expect } from "bun:test"
import { Deferred, Effect, Fiber, Layer, Stream } from "effect"
import * as TestClock from "effect/testing/TestClock"
import { CrossSpawnSpawner } from "@redcode-ai/core/cross-spawn-spawner"
import fs from "node:fs/promises"
import path from "node:path"
import { ShellOutput } from "../../src/tool/shell/output"
import { Truncate } from "../../src/tool/truncate"
import { tmpdirScoped } from "../fixture/fixture"
import { it, testEffect } from "../lib/effect"

const limits = { maxBytes: 50 * 1024, maxLines: 2000 }
const suite = testEffect(Layer.mergeAll(Truncate.defaultLayer, CrossSpawnSpawner.defaultLayer))

describe("shell output", () => {
  it.effect("publishes immediately, coalesces a burst, and stays idle until output changes", () =>
    Effect.gen(function* () {
      const updates: string[] = []
      const paused = yield* Deferred.make<void>()
      const capture = ShellOutput.capture(limits, { write: () => Effect.die("unexpected spill") }, (text) =>
        Effect.sync(() => {
          updates.push(text)
        }),
      )
      const stream = Stream.fromIterable(["first", ...Array<string>(1024).fill(".")]).pipe(
        Stream.concat(Stream.fromEffect(Deferred.succeed(paused, undefined).pipe(Effect.andThen(Effect.never)))),
      )
      const reader = yield* capture.read(stream).pipe(Effect.forkChild)
      yield* Deferred.await(paused)
      expect(updates).toEqual(["first"])
      yield* TestClock.adjust("1 second")
      expect(updates).toEqual(["first", "first" + ".".repeat(1024)])
      yield* TestClock.adjust("3 seconds")
      expect(updates).toHaveLength(2)
      yield* Fiber.interrupt(reader)
      expect((yield* capture.finish()).output).toBe(updates[1])
    }),
  )

  suite.live("keeps one exact UTF-8 copy even after a long line followed by many tiny writes", () =>
    Effect.gen(function* () {
      const trunc = yield* Truncate.Service
      const text = ["赤🔴".repeat(10_000), ...Array<string>(1000).fill("红"), "end"]
      const capture = ShellOutput.capture({ maxBytes: 12, maxLines: 2 }, trunc, () => Effect.void)
      yield* capture.read(Stream.fromIterable(text))
      const result = yield* capture.finish()
      expect(result.metadata.output).not.toContain("�")
      expect(Buffer.byteLength(result.metadata.output)).toBeLessThanOrEqual(12)
      expect(result.output.endsWith("红红红end")).toBe(true)
      const file = result.metadata.outputPath
      if (!file) throw new Error("missing shell output")
      expect((yield* Effect.promise(() => fs.readFile(file, "utf8"))) === text.join("")).toBe(true)
    }),
  )

  suite.live("waits for slow storage and flushes pending bytes on interruption", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const drained = yield* Deferred.make<void>()
      const trunc = yield* Truncate.Service
      const capture = ShellOutput.capture(
        { maxBytes: 8, maxLines: 2 },
        {
          write: (text) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined)
              yield* Deferred.await(release)
              return yield* trunc.write(text)
            }),
        },
        () => Effect.void,
      )
      const stream = Stream.make("long-output").pipe(
        Stream.concat(Stream.make("tail")),
        Stream.concat(Stream.fromEffect(Deferred.succeed(drained, undefined).pipe(Effect.andThen(Effect.never)))),
      )
      const reader = yield* capture.read(stream).pipe(Effect.forkChild)
      yield* Deferred.await(started)
      const premature = yield* Deferred.isDone(drained)
      yield* Deferred.succeed(release, undefined)
      yield* Deferred.await(drained)
      yield* Fiber.interrupt(reader)
      expect(premature).toBe(false)
      const result = yield* capture.finish()
      const file = result.metadata.partialOutputPath
      expect(result.metadata.outputPath).toBeUndefined()
      expect(result.output).toContain("Partial output saved")
      if (!file) throw new Error("pending output lost")
      expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe("long-outputtail")
    }),
  )

  suite.live("a failed append drains the pipe without labeling the preview as a full file", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      const file = path.join(dir, "partial")
      const trunc = yield* Truncate.Service
      const capture = ShellOutput.capture(
        limits,
        {
          write: (text) =>
            Effect.promise(async () => {
              await fs.writeFile(file, text)
              await fs.rename(file, file + ".saved")
              await fs.mkdir(file)
              return file
            }),
        },
        () => Effect.void,
      )
      yield* capture.read(Stream.make("x".repeat(60_000), "z".repeat(80_000), "finished"))
      const result = yield* capture.finish()
      expect(result.metadata.outputSaveFailed).toBe(true)
      expect(result.metadata.outputPath).toBeUndefined()
      expect(result.output).toContain("could not be saved")
      expect(result.output.endsWith("finished")).toBe(true)
      const fitted = yield* trunc.result(
        { output: result.output, outputSaveFailed: result.metadata.outputSaveFailed },
        { model: { providerID: "deepseek" } },
      )
      expect(fitted.metadata.outputPath).toBeUndefined()
      expect(fitted.output).not.toContain("Full output saved")
    }),
  )

  it.effect("does not retry failed storage for each output chunk", () =>
    Effect.gen(function* () {
      let attempts = 0
      const capture = ShellOutput.capture(
        { maxBytes: 10, maxLines: 2 },
        {
          write: () => {
            attempts++
            return Effect.die(new Error("storage unavailable"))
          },
        },
        () => Effect.void,
      )
      yield* capture.read(Stream.make("x".repeat(32), "x".repeat(90), "done"))
      const result = yield* capture.finish()
      expect(attempts).toBe(1)
      expect(result.metadata.outputPath).toBeUndefined()
      expect(result.output).toContain("could not be saved")
      expect(result.output.endsWith("done")).toBe(true)
    }),
  )
})

describe("long Bun output", () => {
  const message = [
    "bun test v1.4.5 (abc)",
    "src/算盘.test.ts:",
    "Expected: 2",
    "Received: 1",
    "    at src/算盘.test.ts:9:3",
    "(fail) 算盘",
    "(pass) later case\r\n".repeat(100).trimEnd(),
    " 100 pass",
    " 1 fail",
    "Ran 101 tests across 1 file. [1.0s]",
  ].join("\r\n")

  const skipped = message
    .replace("Expected: 2", "(skip) Windows only\r\nExpected: 2")
    .replace(
      " 100 pass",
      "1 tests skipped:\r\n(skip) Windows only\r\n1 tests failed:\r\n(fail) 算盘\r\n 100 pass\r\n 1 skip",
    )
    .replace("Ran 101", "Ran 102")

  suite.live("keeps earlier failure details across chunks and saves the unfiltered report", () =>
    Effect.gen(function* () {
      const trunc = yield* Truncate.Service
      const capture = ShellOutput.capture(
        { ...limits, maxBytes: 512 },
        trunc,
        () => Effect.void,
        "bun test --timeout 30000 ./test",
      )
      yield* capture.read(Stream.fromIterable(Array.from(skipped)))
      const result = yield* capture.finish(1)
      expect(result.output).toContain("passing cases omitted")
      expect(result.output).toContain("Expected: 2\nReceived: 1")
      expect(result.output).toContain("算盘.test.ts:9:3")
      expect(result.output).toContain("(fail) 算盘")
      expect(result.output).toContain("100 pass")
      expect(result.output).toContain("(skip) Windows only")
      expect(result.output).toContain("1 skip")
      expect(result.output).not.toContain("later case")
      expect(result.metadata.truncated).toBe(true)
      expect(result.metadata.output).toContain("later case")
      const file = result.metadata.outputPath
      if (!file) throw new Error("missing Bun test output")
      expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe(skipped)
    }),
  )

  suite.live("uses the original tail on mixed commands, incomplete runs, contradictory counts and unknown exits", () =>
    Effect.gen(function* () {
      const trunc = yield* Truncate.Service
      for (const [command, text, exit] of [
        ["bun test", skipped.replace("1 skip", "2 skip"), 1],
        ["bun test", skipped.replace("Windows only", "Ubuntu only"), 1],
        ["bun test && echo ok", message, 1],
        ["bun test --concurrent", message, 1],
        ["bun test", message, null],
        ["bun test", message, 0],
        ["bun test", message.replace("100 pass", "99 pass"), 1],
        ["bun test", message.replace("Ran 101", "Ran 100"), 1],
        ["bun test", message.split("Ran 101")[0], 1],
        ["bun test", message.replace("Expected: 2", "X".repeat(700)), 1],
      ] as const) {
        const capture = ShellOutput.capture({ ...limits, maxBytes: 512 }, trunc, () => Effect.void, command)
        yield* capture.read(Stream.make(text))
        const result = yield* capture.finish(exit)
        expect(result.output).toContain("...output truncated...")
        expect(result.output).toContain("(pass) later case")
      }
    }),
  )
})
