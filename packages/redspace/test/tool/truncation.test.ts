import { describe, test, expect } from "bun:test"
import { NodeFileSystem, NodePath } from "@effect/platform-node"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { Effect, FileSystem, Layer } from "effect"
import { Truncate } from "@/tool/truncate"
import type { Agent } from "@/agent/agent"
import { ImageTokens } from "@/session/image-tokens"
import { Identifier } from "../../src/id/id"
import { Process } from "@/util/process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "path"
import { testEffect } from "../lib/effect"
import { writeFileStringScoped } from "../lib/filesystem"
import { TestConfig } from "../fixture/config"
import { Token } from "@/util/token"

const ROOT = path.resolve(import.meta.dir, "..", "..")

const services = Layer.mergeAll(Truncate.defaultLayer, NodeFileSystem.layer, AppFileSystem.defaultLayer)
const it = testEffect(services)

const taskAgent = (action: "allow" | "deny"): Agent.Info => ({
  name: "test",
  mode: "primary",
  options: {},
  permission: [{ permission: "task", pattern: "*", action }],
})

describe("Truncate", () => {
  it.live("logs fitting savings without exposing audit metadata or raw content", () =>
    Effect.gen(function* () {
      const logDir = yield* Effect.promise(() => fs.mkdtemp(path.join(os.tmpdir(), "redcode-truncation-log-")))
      yield* Effect.addFinalizer(() => Effect.promise(() => fs.rm(logDir, { recursive: true, force: true })))
      // 260930 Red 唯一 sentinel：原文任何一段（哪怕只是头尾预览）漏进日志都能被 slice 断言抓到。
      // 只靠 not.toContain(整条原文) 挡不住「 preview = original.slice(0, 500) 」这类回归。
      // sentinel 与重复次数单独内联进子进程脚本——整条原文 JSON 化会超 Windows CreateProcess
      // 32K 命令行上限（表现为 spawn errno UNKNOWN），构造公式在测试与子进程两端保持一致。
      const sentinel = `RAW_OUTPUT_SENTINEL_${crypto.randomUUID()}`
      const repeat = 40_000
      const original = sentinel + "中文".repeat(repeat)
      const script = `
        import { mkdir } from "node:fs/promises"
        import { NodeFileSystem } from "@effect/platform-node"
        import { AppFileSystem } from "@redcode-ai/core/filesystem"
        import { Global } from "@redcode-ai/core/global"
        import * as Log from "@redcode-ai/core/util/log"
        import { Effect, Layer } from "effect"
        import { Truncate } from "@/tool/truncate"

        const logDir = ${JSON.stringify(logDir)}
        await mkdir(logDir, { recursive: true })
        Global.Path.log = logDir
        await Log.init({ print: false, dev: true })
        const result = await Effect.runPromise(
          Effect.gen(function* () {
            const svc = yield* Truncate.Service
            return yield* svc.result({ output: ${JSON.stringify(sentinel)} + "中文".repeat(${repeat}) })
          }).pipe(Effect.provide(Layer.mergeAll(Truncate.defaultLayer, NodeFileSystem.layer, AppFileSystem.defaultLayer))),
        )
        process.stdout.write(JSON.stringify(result))
      `
      const child = yield* Effect.promise(() =>
        Process.run([process.execPath, "-e", script], { cwd: ROOT, timeout: 30_000 }),
      )
      const result = JSON.parse(child.stdout.toString())
      const log = yield* Effect.promise(() => fs.readFile(path.join(logDir, "dev.log"), "utf8"))

      expect(child.code).toBe(0)
      expect("audit" in result.metadata).toBe(false)
      expect(log).toContain("service=truncation")
      expect(log).toContain("stage=model-budget")
      expect(log).toContain(`originalBytes=${Buffer.byteLength(original)}`)
      expect(log).toContain(`visibleBytes=${Buffer.byteLength(result.output)}`)
      expect(log).toContain(`estimatedTextTokensBefore=${Token.estimateReporting(original)}`)
      expect(log).toContain(`estimatedTextTokensAfter=${Token.estimateReporting(result.output)}`)
      expect(log).toContain(
        `estimatedTextTokensSaved=${Token.estimateReporting(original) - Token.estimateReporting(result.output)}`,
      )
      expect(log).toContain("estimator=heuristic-cjk")
      expect(log).toContain("spillSaved=true")
      expect(log).toContain("attachmentsBefore=0")
      expect(log).toContain("attachmentsAfter=0")
      // 260930 Red 审计契约（docs/notes/implemented/feature/2026-09-30-tool-output-fitting-audit.md）：
      // 统计字段（上方已逐条断言）允许存在；原文、头尾预览、附件原文一律不得出现。
      expect(log).not.toContain(original)
      expect(log).not.toContain(sentinel)
      expect(log).not.toContain(original.slice(0, 100))
      expect(log).not.toContain(original.slice(-100))
    }),
  )

  describe("output", () => {
    const rows = Array.from({ length: 100 }, (_, i) => `line${i}`)
    const lines = rows.join("\n")
    const preview = (content: string) => content.split("\n").filter((line) => /^line\d+$/.test(line))

    it.live("returns short content unchanged without a file", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const content = "line1\nline2\nline3"
        expect(yield* svc.output(content)).toStrictEqual({ content, truncated: false })
      }),
    )

    it.live("truncates a single line by UTF-8 bytes, not character count", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const content = "赤".repeat(Math.floor(Truncate.MAX_BYTES / 3) + 1)
        const result = yield* svc.output(content)
        if (!result.truncated) throw new Error("expected byte truncation")
        expect(result.content).toContain("bytes truncated...")
        expect(yield* (yield* AppFileSystem.Service).readFileString(result.outputPath)).toBe(content)
      }),
    )

    it.live("splits the line preview 4:1 and saves the complete output", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const result = yield* svc.output(lines, { maxLines: 10 })
        if (!result.truncated) throw new Error("expected line truncation")
        expect(preview(result.content)).toEqual([...rows.slice(0, 8), ...rows.slice(-2)])
        expect(result.content).toContain("...90 lines truncated...")
        expect(result.content).toContain(result.outputPath)
        expect(yield* (yield* AppFileSystem.Service).readFileString(result.outputPath)).toBe(lines)
      }),
    )

    for (const direction of ["head", "tail"] as const) {
      it.live(`keeps only the requested ${direction}`, () =>
        Effect.gen(function* () {
          const result = yield* (yield* Truncate.Service).output(lines, { maxLines: 3, direction })
          expect(preview(result.content)).toEqual(direction === "head" ? rows.slice(0, 3) : rows.slice(-3))
        }),
      )
    }

    it.live("limits() defaults to 2000 lines and 50 KiB without Config", () =>
      Effect.gen(function* () {
        expect(yield* (yield* Truncate.Service).limits()).toEqual({ maxLines: 2000, maxBytes: 50 * 1024 })
      }),
    )

    const config = TestConfig.layer({ get: () => Effect.succeed({ tool_output: { max_lines: 10, max_bytes: 1024 } }) })
    const configured = testEffect(Layer.merge(services, config))
    configured.live("enforces each tool_output limit unless overridden per call", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const longLine = "a".repeat(1025)
        expect(yield* svc.limits()).toEqual({ maxLines: 10, maxBytes: 1024 })
        expect((yield* svc.output(lines)).content).toContain("...90 lines truncated...")
        expect((yield* svc.output(longLine)).content).toContain("bytes truncated...")
        expect((yield* svc.output(lines, { maxLines: 100 })).truncated).toBe(false)
        expect((yield* svc.output(longLine, { maxBytes: 1025 })).truncated).toBe(false)
      }),
    )

    for (const action of ["allow", "deny"] as const) {
      it.live(`tailors the recovery hint to task permission: ${action}`, () =>
        Effect.gen(function* () {
          const result = yield* (yield* Truncate.Service).output(lines, { maxLines: 10 }, taskAgent(action))
          expect(result.content).toContain("Grep")
          expect(result.content.includes("Task tool")).toBe(action === "allow")
        }),
      )
    }

    test("loads truncate effect in a fresh process", async () => {
      const out = await Process.run([process.execPath, "run", path.join(ROOT, "src", "tool", "truncate.ts")], {
        cwd: ROOT,
      })

      expect(out.code).toBe(0)
    }, 20000)
  })

  describe("result", () => {
    const image = (label: string) => ({
      mime: "image/png",
      url: `data:image/png;base64,${Buffer.from(label).toString("base64")}`,
    })

    // spill 写盘一律失败：验证 fail-soft —— 预览仍然有界，且如实说「没能保存」
    const spillFailIt = testEffect(
      Truncate.layer.pipe(
        Layer.provide(
          Layer.mock(AppFileSystem.Service)({
            ensureDir: () => Effect.die("simulated spill failure"),
            writeFileString: () => Effect.die("simulated spill failure"),
            writeWithDirs: () => Effect.die("simulated spill failure"),
            readDirectory: () => Effect.succeed([]),
            // PartialEffectful 只把 Effect 方法变可选，globMatch / sink / [TypeId] 这类
            // 非 Effect 成员仍然要求齐 —— 文件系统 mock 填不出有意义的值，只覆盖本用例
            // 真正走到的四个方法
          } as any),
        ),
        Layer.provide(NodePath.layer),
      ),
    )

    it.live("keeps text and images within the model-visible token budget and spills the rest", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const fsys = yield* AppFileSystem.Service
        const text = "x".repeat(52_000)
        const images = Array.from({ length: 32 }, (_, i) => image(`image-${i}`))
        const result = yield* svc.result({ output: text, attachments: images }, { model: { providerID: "deepseek" } })

        expect(result.metadata.truncated).toBe(true)
        const model = { providerID: "deepseek" }
        expect(
          ImageTokens.estimateToolResult({ text: result.output, attachments: result.attachments ?? [] }, model),
        ).toBeLessThanOrEqual(ImageTokens.TOOL_RESULT_TOKEN_BUDGET)
        // 模拟内容无可解析尺寸，每张按 Flash 上限与包壳计算。
        expect(result.attachments).toHaveLength(12)
        expect((yield* fsys.readDirectory(result.metadata.mediaPath!))).toHaveLength(20)
        expect(result.output).toContain("chars omitted")
        expect(result.output).toContain("Full output saved to:")

        const written = yield* fsys.readFileString(result.metadata.outputPath!)
        expect(written).toBe(text)
      }),
    )

    it.live("saves images displaced by the recovery notice itself", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const fsys = yield* AppFileSystem.Service
        const model = { providerID: "deepseek" }
        const png = (width: number, height: number) => {
          const bytes = Buffer.from("89504e470d0a1a0a0000000d494844520000000000000000", "hex")
          bytes.writeUInt32BE(width, 16)
          bytes.writeUInt32BE(height, 20)
          return { mime: "image/png", url: "data:image/png;base64," + bytes.toString("base64") }
        }
        // 13,528 tokens before the notice. Reserving the long path displaces the last image.
        const attachments = [...Array(13).fill(png(1920, 1080)), png(1024, 768)]
        const output = "x".repeat(52_000)
        expect(ImageTokens.fitToolResult({ text: output, attachments }, model).dropped).toHaveLength(0)
        const result = yield* svc.result({ output, outputPath: "x".repeat(420), attachments }, { model })
        expect(result.attachments).toHaveLength(13)
        expect(result.metadata.mediaPath).toBeDefined()
        expect(yield* fsys.readDirectory(result.metadata.mediaPath!)).toHaveLength(1)
        expect(result.output).toContain("1 attachment(s) omitted")
        expect(ImageTokens.estimateToolResult({ text: result.output, attachments: result.attachments }, model))
          .toBeLessThanOrEqual(ImageTokens.TOOL_RESULT_TOKEN_BUDGET)
      }),
    )

    it.live("drops attachments from the tail and saves them beside the text", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const fsys = yield* AppFileSystem.Service
        const text = "y".repeat(52_000)
        const images = Array.from({ length: 40 }, (_, i) => image(`image-${i}`))
        const result = yield* svc.result({ output: text, attachments: images }, { model: { providerID: "deepseek" } })

        expect(result.metadata.truncated).toBe(true)
        expect(result.attachments!.length).toBeLessThan(40)
        expect(result.metadata.mediaPath).toBeDefined()
        const saved = yield* fsys.readDirectory(result.metadata.mediaPath!)
        expect(saved.length).toBe(40 - result.attachments!.length)
        expect(saved.some((name) => name.endsWith(".png"))).toBe(true)
      }),
    )

    it.live("bounds non-image attachment count and spills the omitted files", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const fsys = yield* AppFileSystem.Service
        const attachments = Array.from({ length: 33 }, (_, i) => ({
          mime: "application/pdf",
          url: `data:application/pdf;base64,${Buffer.from(`pdf-${i}`).toString("base64")}`,
        }))
        const result = yield* svc.result({ output: "report", attachments }, { model: { providerID: "deepseek" } })

        expect(result.metadata.truncated).toBe(true)
        expect(result.attachments).toHaveLength(32)
        expect(result.output).toContain("1 attachment(s) omitted")
        expect(result.metadata.mediaPath).toBeDefined()
        expect(yield* fsys.readDirectory(result.metadata.mediaPath!)).toHaveLength(1)
      }),
    )

    spillFailIt.live("keeps the preview bounded and reports that the spill failed", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const text = "z".repeat(80_000)
        const result = yield* svc.result({ output: text }, { model: { providerID: "deepseek" } })

        expect(result.metadata.truncated).toBe(true)
        expect(result.metadata.outputPath).toBeUndefined()
        expect("audit" in result.metadata).toBe(false)
        expect(result.output).toContain("could not be saved")
        expect(result.output).toContain("model-visible token budget")
        expect(result.output).not.toContain(text)
        expect(ImageTokens.estimateToolResult({ text: result.output }, { providerID: "deepseek" })).toBeLessThanOrEqual(
          ImageTokens.TOOL_RESULT_TOKEN_BUDGET,
        )
      }),
    )

    it.live("reuses an existing full-output file without overwriting it with the preview", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const fsys = yield* AppFileSystem.Service
        const full = "full output from tool before its preview"
        const outputPath = yield* svc.write(full)
        const result = yield* svc.result(
          { output: "z".repeat(80_000), outputPath },
          { model: { providerID: "deepseek" } },
        )

        expect(result.metadata.truncated).toBe(true)
        expect(result.metadata.outputPath).toBe(outputPath)
        expect("audit" in result.metadata).toBe(false)
        expect(result.output).toContain(`Full output saved to: ${outputPath}`)
        expect(result.output).not.toContain("could not be saved")
        expect(yield* fsys.readFileString(outputPath)).toBe(full)
      }),
    )
    // 261023 Red 截断提示按工具点名收窄参数（借鉴 Step-Code STEP_TRUNCATION_HINTS）：
    // grep 被截断时，通用提示「用 Grep 搜全文」是循环指令，模型需要的是「把 pattern 收窄」。
    it.live("names the truncated tool's own narrowing knobs", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const result = yield* svc.result(
          { output: "x".repeat(80_000) },
          { model: { providerID: "deepseek" }, tool: "grep" },
        )

        expect(result.metadata.truncated).toBe(true)
        expect(result.output).toContain("Narrow the pattern")
        expect(result.output).toContain("model-visible token budget")
      }),
    )

    it.live("falls back to the generic hint for tools without knobs", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const result = yield* svc.result(
          { output: "x".repeat(80_000) },
          { model: { providerID: "deepseek" }, tool: "some_future_tool" },
        )

        expect(result.metadata.truncated).toBe(true)
        expect(result.output).not.toContain("Narrow the")
        expect(result.output).toContain("Use Grep to search the full content")
      }),
    )

    it.live("keeps the knob alongside Task delegation when the agent may delegate", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const result = yield* svc.result(
          { output: "x".repeat(80_000) },
          { model: { providerID: "deepseek" }, tool: "read" },
          taskAgent("allow"),
        )

        expect(result.metadata.truncated).toBe(true)
        expect(result.output).toContain("narrower offset/limit")
        expect(result.output).toContain("Task tool")
      }),
    )
  })

  describe("cleanup", () => {
    const DAY_MS = 24 * 60 * 60 * 1000

    it.live("deletes files older than 7 days and preserves recent files", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const fs = yield* FileSystem.FileSystem

        yield* fs.makeDirectory(Truncate.DIR, { recursive: true })

        const old = path.join(Truncate.DIR, Identifier.create("tool", "ascending", Date.now() - 10 * DAY_MS))
        const recent = path.join(Truncate.DIR, Identifier.create("tool", "ascending", Date.now() - 3 * DAY_MS))

        yield* writeFileStringScoped(old, "old content")
        yield* writeFileStringScoped(recent, "recent content")
        yield* svc.cleanup()

        expect(yield* fs.exists(old)).toBe(false)
        expect(yield* fs.exists(recent)).toBe(true)
      }),
    )
  })
})
