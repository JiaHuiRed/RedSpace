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
  it.effect("publishes immediately, coalesces a burst, and stays idle until output changes", function* () {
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
  })

  suite.live("keeps one exact UTF-8 copy even after a long line followed by many tiny writes", function* () {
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
  })

  suite.live("waits for slow storage and flushes pending bytes on interruption", function* () {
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
  })

  suite.live("a failed append drains the pipe without labeling the preview as a full file", function* () {
    const file = path.join(yield* tmpdirScoped(), "partial")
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
  })

  it.effect("does not retry failed storage for each output chunk", function* () {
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
  })
})

describe("successful shell previews", () => {
  const rows = Array.from({ length: 160 }, (_, i) => `正在处理 🔴 packages/project/src/file-${i}.ts`)
  const text = rows.join("\r\n") + "\r\n"

  suite.live("preserves errors and the last record when sampling a large JSON response", function* () {
    const trunc = yield* Truncate.Service
    const items = Array.from({ length: 1200 }, (_, id) => ({ id, status: id === 599 ? "failed" : "ok", note: rows[0] }))
    const raw = JSON.stringify({ items: [...items, { businessCode: "COST_BAD" }], hasMore: true })
    const capture = ShellOutput.capture(limits, trunc, () => Effect.void, "report")
    yield* capture.read(Stream.make(raw.slice(0, 256), raw.slice(256)))
    const result = yield* capture.finish(0)
    expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(4096)
    expect(result.output).toContain('"id":599,"status":"failed"')
    expect(result.output).toContain("COST_BAD")
    expect(result.output).toContain('"hasMore":true')
    const file = result.metadata.outputPath
    if (!file) throw new Error("missing full JSON")
    expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe(raw)
  })

  suite.live("keeps diagnostics in context and accounts for each gap in a complete UTF-8 log", function* () {
    const trunc = yield* Truncate.Service
    const original = text.replace(rows[60], "warning: deprecated").replace(rows[110], "错误：已恢复")
    const capture = ShellOutput.capture(limits, trunc, () => Effect.void, "build")
    yield* capture.read(Stream.make(original.slice(0, 321), original.slice(321)))
    const result = yield* capture.finish(0)
    expect(result.metadata.truncated).toBe(true)
    const file = result.metadata.outputPath
    if (!file) throw new Error("missing original log")
    expect(result.output).toContain(`Full output saved to: ${file}`)
    expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe(original)
    expect(Buffer.byteLength(result.output)).toBeLessThan(Buffer.byteLength(original) / 2)
    expect(result.output).toContain(rows[0])
    expect(result.output).toContain(rows[159])
    expect(result.output).toContain(`${rows[59]}\r\nwarning: deprecated\r\n${rows[61]}`)
    expect(result.output).toContain(`${rows[109]}\r\n错误：已恢复\r\n${rows[111]}`)
    const gaps = [...result.output.matchAll(/(\d+) lines omitted/g)]
    expect(gaps).toHaveLength(3)
    const kept = result.output.match(/正在处理|warning: deprecated|错误：已恢复/g) ?? []
    expect(gaps.reduce((n, gap) => n + Number(gap[1]), 0) + kept.length).toBe(rows.length)
  })

  suite.live("keeps Git file boundaries and never re-compresses a hard-limit tail", function* () {
    const trunc = yield* Truncate.Service
    const diff = text.replace(rows[80], "diff --git a/b.ts b/b.ts")
    for (const maxLines of [200, 80]) {
      const capture = ShellOutput.capture({ ...limits, maxLines }, trunc, () => Effect.void, "git diff")
      yield* capture.read(Stream.make(diff))
      const result = yield* capture.finish(0)
      expect(result.metadata.truncated).toBe(true)
      if (maxLines === 200) {
        expect(result.output).toContain("lines omitted")
        expect(result.output).toContain("diff --git a/b.ts b/b.ts")
      } else {
        expect(result.output.endsWith(diff.split("\n").slice(-80).join("\n"))).toBe(true)
        expect(result.output).not.toContain("lines omitted")
      }
    }
  })

  suite.live("returns the original if optional storage fails or saves only a prefix", function* () {
    const trunc = yield* Truncate.Service
    for (const partial of [false, true]) {
      let attempts = 0
      const capture = ShellOutput.capture(
        limits,
        {
          write: (value) => {
            attempts++
            return partial ? trunc.write(value.slice(0, 100)) : Effect.die("disk full")
          },
        },
        () => Effect.void,
      )
      yield* capture.read(Stream.make(text))
      const result = yield* capture.finish(0)
      expect(attempts).toBe(1)
      expect(result.metadata.truncated).toBe(false)
      expect(result.metadata.outputPath).toBeUndefined()
      expect(result.metadata.outputSaveFailed).toBeUndefined()
      expect(result.output === text).toBe(true)
    }
  })

  it.effect("does not spill failures, unknown exits, interrupted reads or low-value previews", function* () {
    let attempts = 0
    for (const [exit, value, interrupted] of [
      [1, text.replace(rows[80], "error: compiler failed")],
      [null, text],
      [undefined, text],
      [0, text, true],
      [0, "x\n".repeat(100)],
      [0, "warning: check this\n".repeat(200)],
      [0, "x".repeat(8000) + "\n.\n".repeat(40)],
    ] as const) {
      const capture = ShellOutput.capture(
        limits,
        {
          write: () => {
            attempts++
            return Effect.die("unexpected spill")
          },
        },
        () => Effect.void,
      )
      const stream = Stream.make(value)
      if (interrupted) yield* capture.read(Stream.concat(stream, Stream.fail("closed"))).pipe(Effect.flip)
      else yield* capture.read(stream)
      const result = yield* capture.finish(exit)
      expect(result.output === value).toBe(true)
      expect(result.metadata.truncated).toBe(false)
    }
    expect(attempts).toBe(0)
  })
})

describe("long Bun output", () => {
  suite.live("only uses validated Bun summaries for successful runs below the hard limit", function* () {
    const trunc = yield* Truncate.Service
    for (const passes of [200, 201]) {
      const original = [
        "bun test v1.4.5",
        "(pass) long passing case\n".repeat(100),
        "custom print from test",
        "(pass) long passing case\n".repeat(100),
        ` ${passes} pass`,
        " 0 fail",
        "Ran 200 tests across 1 file.",
      ].join("\n")
      const capture = ShellOutput.capture(limits, trunc, () => Effect.void, "bun test")
      yield* capture.read(Stream.make(original))
      const result = yield* capture.finish(0)
      expect(result.metadata.truncated).toBe(passes === 200)
      if (passes !== 200) expect(result.output === original).toBe(true)
      expect(result.output).toContain("custom print from test")
      if (passes === 200) expect(result.output).toContain("passing cases omitted")
    }
  })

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

  suite.live("keeps earlier failure details across chunks and saves the unfiltered report", function* () {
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
  })

  suite.live("uses the original tail on mixed commands, incomplete runs, contradictory counts and unknown exits", function* () {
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
  })
})
