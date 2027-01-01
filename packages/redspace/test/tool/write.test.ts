import { Instruction } from "@/session/instruction"
import { afterEach, describe, expect } from "bun:test"
import { Cause, Effect, Exit, Layer } from "effect"
import path from "path"
import fs from "fs/promises"
import { WriteTool } from "../../src/tool/write"
import { EditTool } from "../../src/tool/edit"
import { ApplyPatchTool } from "../../src/tool/apply_patch"
import { LSP } from "@/lsp/lsp"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { Bus } from "../../src/bus"
import { Format } from "../../src/format"
import { Truncate } from "@/tool/truncate"
import { Tool } from "@/tool/tool"
import { Agent } from "../../src/agent/agent"
import { SessionID } from "../../src/session/schema"
import { CrossSpawnSpawner } from "@redcode-ai/core/cross-spawn-spawner"
import { disposeAllInstances, TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { FileTime } from "@/file/time"
import { toolContext } from "../fixture/tool-context"

const ctx = toolContext({ sessionID: SessionID.make("ses_test-write-session"), callID: "" })

afterEach(async () => {
  await disposeAllInstances()
})

const it = testEffect(
  Layer.mergeAll(
    LSP.defaultLayer,
    AppFileSystem.defaultLayer,
    Bus.layer,
    RuntimeFlags.defaultLayer,
    Format.defaultLayer,
    CrossSpawnSpawner.defaultLayer,
    Truncate.defaultLayer,
    Agent.defaultLayer,
    Instruction.defaultLayer,
  ),
)

const init = Effect.fn("WriteToolTest.init")(function* () {
  const info = yield* WriteTool
  return yield* info.init()
})

const run = Effect.fn("WriteToolTest.run")(function* (
  args: Tool.InferParameters<typeof WriteTool>,
  next: Tool.Context = ctx,
) {
  const tool = yield* init()
  return yield* tool.execute(args, next)
})

// 260810 cc: write 现在有"写前已读"守卫（FileTime），测试铺的既有文件视同已读
const seed = Effect.fn("WriteToolTest.seed")(function* (p: string, content: string) {
  yield* Effect.promise(() => fs.writeFile(p, content, "utf-8"))
  yield* FileTime.record(ctx.sessionID, p)
})

describe("exclusive creation after approval", () => {
  for (const tool of ["write", "edit", "apply_patch"] as const) {
    it.instance(`${tool} preserves a competing file created after the last check`, function* () {
      const afs = yield* AppFileSystem.Service
      const { directory } = yield* TestInstance
      const filePath = path.join(directory, "target.txt")
      const other = "\uFEFF另一扇窗口\r\n"
      // Interpose at the actual write, not ctx.ask: the whole batch has already passed verification.
      const compete = (file: string) => path.basename(file) === "target.txt"
        ? Effect.promise(() => fs.writeFile(file, other, { flag: "wx", encoding: "utf8" }))
        : Effect.void
      const exit = yield* Effect.gen(function* () {
        if (tool === "write") return yield* run({ filePath, content: "tool" })
        if (tool === "edit") {
          const edit = yield* (yield* EditTool).init()
          return yield* edit.execute({ filePath, oldString: "", newString: "tool" }, ctx)
        }
        const patch = yield* (yield* ApplyPatchTool).init()
        return yield* patch.execute({
          input: "*** Begin Patch\n*** Add File: a\n+1\n*** Add File: target.txt\n+tool\n*** Add File: c\n+3\n*** End Patch",
        }, ctx)
      }).pipe(
        Effect.provideService(AppFileSystem.Service, {
          ...afs,
          writeWithDirs: (file, ...args) => compete(file).pipe(Effect.andThen(afs.writeWithDirs(file, ...args))),
          writeFileString: (file, ...args) => compete(file).pipe(Effect.andThen(afs.writeFileString(file, ...args))),
        }),
        Effect.exit,
      )
      expect(yield* Effect.promise(() => fs.readFile(filePath, "utf8"))).toBe(other)
      if (Exit.isSuccess(exit)) throw new Error("Expected a create conflict")
      const message = Cause.pretty(exit.cause)
      expect(message).toContain("already exists")
      if (tool !== "apply_patch") return
      expect(message).toContain('Written: "a"\nNot written (already exists): "target.txt"\nNot started: "c"')
      expect(yield* afs.readFileString(path.join(directory, "a"))).toBe("1\n")
      expect(yield* afs.exists(path.join(directory, "c"))).toBe(false)
    })
  }
})

describe("tool.write", () => {
  it.instance("creation refuses a directory that was replaced while waiting for approval", function* () {
    const dir = path.join((yield* TestInstance).directory, "approved")
    const filePath = path.join(dir, "new.txt")
    yield* Effect.promise(() => fs.mkdir(dir))
    const result = yield* run({ filePath, content: "new" }, {
      ...ctx,
      ask: () => Effect.promise(async () => {
        await fs.rename(dir, dir + "-before")
        await fs.mkdir(dir)
      }),
    }).pipe(Effect.exit)
    expect(result._tag).toBe("Failure")
    expect(yield* Effect.promise(() => Bun.file(filePath).exists())).toBe(false)
  })

  describe("new file creation", () => {
    it.instance("creates parent directories if needed", function* () {
      const filepath = path.join((yield* TestInstance).directory, "nested", "deep", "file.txt")
      const result = yield* run({ filePath: filepath, content: "nested content" })

      expect(result.output).toContain("Wrote file successfully")
      expect(result.metadata.exists).toBe(false)
      expect(result.title).toEndWith(path.join("nested", "deep", "file.txt"))
      const content = yield* Effect.promise(() => fs.readFile(filepath, "utf-8"))
      expect(content).toBe("nested content")
    })

    it.instance("handles relative paths by resolving to instance directory", function* () {
      const test = yield* TestInstance
      yield* run({ filePath: "relative.txt", content: "relative content" })

      const content = yield* Effect.promise(() => fs.readFile(path.join(test.directory, "relative.txt"), "utf-8"))
      expect(content).toBe("relative content")
    })
  })

  describe("existing file overwrite", () => {
    it.instance("overwrites existing file content", function* () {
      const filepath = path.join((yield* TestInstance).directory, "existing.txt")
      yield* seed(filepath, "old content")
      const result = yield* run({ filePath: filepath, content: "new content" })

      expect(result.output).toContain("Wrote file successfully")
      expect(result.metadata.exists).toBe(true)
      expect(result.metadata.filepath).toBe(filepath)

      const content = yield* Effect.promise(() => fs.readFile(filepath, "utf-8"))
      expect(content).toBe("new content")
    })

    it.instance("preserves BOM when overwriting existing files", function* () {
      const filepath = path.join((yield* TestInstance).directory, "existing.cs")
      const bom = String.fromCharCode(0xfeff)
      yield* seed(filepath, `${bom}using System;\n`)

      yield* run({ filePath: filepath, content: "using Up;\n" })

      const content = yield* Effect.promise(() => fs.readFile(filepath, "utf-8"))
      expect(content.charCodeAt(0)).toBe(0xfeff)
      expect(content.slice(1)).toBe("using Up;\n")
    })

    it.instance("restores BOM after formatter strips it", function* () {
      const filepath = path.join((yield* TestInstance).directory, "formatted.cs")
      const bom = String.fromCharCode(0xfeff)
      yield* seed(filepath, `${bom}using System;\n`)

      yield* run({ filePath: filepath, content: "using Up;\n" })

      const content = yield* Effect.promise(() => fs.readFile(filepath, "utf-8"))
      expect(content.charCodeAt(0)).toBe(0xfeff)
      expect(content.slice(1)).toBe("using Up;\n")
    }, {
      config: {
        formatter: {
          stripbom: {
            extensions: [".cs"],
            command: [
              "node",
              "-e",
              "const fs = require('fs'); const file = process.argv[1]; let text = fs.readFileSync(file, 'utf8'); if (text.charCodeAt(0) === 0xfeff) text = text.slice(1); fs.writeFileSync(file, text, 'utf8')",
              "$FILE",
            ],
          },
        },
      },
    })
  })

  describe("file permissions", () => {
    it.instance("sets file permissions when writing sensitive data", function* () {
      const filepath = path.join((yield* TestInstance).directory, "sensitive.json")
      yield* run({ filePath: filepath, content: JSON.stringify({ secret: "data" }) })

      if (process.platform !== "win32") {
        const stats = yield* Effect.promise(() => fs.stat(filepath))
        expect(stats.mode & 0o777).toBe(0o644)
      }
    })
  })

  describe("content types", () => {
    it.instance("writes JSON content", function* () {
      const filepath = path.join((yield* TestInstance).directory, "data.json")
      const data = { key: "value", nested: { array: [1, 2, 3] } }
      yield* run({ filePath: filepath, content: JSON.stringify(data, null, 2) })

      const content = yield* Effect.promise(() => fs.readFile(filepath, "utf-8"))
      expect(JSON.parse(content)).toEqual(data)
    })

    it.instance("writes binary-safe content", function* () {
      const filepath = path.join((yield* TestInstance).directory, "binary.bin")
      const content = "Hello\x00World\x01\x02\x03"
      yield* run({ filePath: filepath, content })

      const buf = yield* Effect.promise(() => fs.readFile(filepath))
      expect(buf.toString()).toBe(content)
    })

    it.instance("writes empty content", function* () {
      const filepath = path.join((yield* TestInstance).directory, "empty.txt")
      yield* run({ filePath: filepath, content: "" })

      const content = yield* Effect.promise(() => fs.readFile(filepath, "utf-8"))
      expect(content).toBe("")

      const stats = yield* Effect.promise(() => fs.stat(filepath))
      expect(stats.size).toBe(0)
    })

    it.instance("writes multi-line content", function* () {
      const filepath = path.join((yield* TestInstance).directory, "multiline.txt")
      const lines = ["Line 1", "Line 2", "Line 3", ""].join("\n")
      yield* run({ filePath: filepath, content: lines })

      const content = yield* Effect.promise(() => fs.readFile(filepath, "utf-8"))
      expect(content).toBe(lines)
    })

    it.instance("handles different line endings", function* () {
      const filepath = path.join((yield* TestInstance).directory, "crlf.txt")
      const content = "Line 1\r\nLine 2\r\nLine 3"
      yield* run({ filePath: filepath, content })

      const buf = yield* Effect.promise(() => fs.readFile(filepath))
      expect(buf.toString()).toBe(content)
    })
  })

  // 260810 cc audit R2: 写前已读守卫（FileTime）
  describe("写前已读守卫", () => {
    it.instance("拒绝覆写本会话从未 read 过的文件", function* () {
      const filepath = path.join((yield* TestInstance).directory, "unread.txt")
      // 绕过 seed()（它会记录已读），模拟外部落盘的文件
      yield* Effect.promise(() => fs.writeFile(filepath, "external content", "utf-8"))

      const exit = yield* run({ filePath: filepath, content: "stomp" }).pipe(Effect.exit)
      expect(exit._tag).toBe("Failure")

      const content = yield* Effect.promise(() => fs.readFile(filepath, "utf-8"))
      expect(content).toBe("external content")
    })

    it.instance("拒绝覆写读后被外部改动过的文件", function* () {
      const filepath = path.join((yield* TestInstance).directory, "stale.txt")
      yield* seed(filepath, "original")
      // 261108 Red 同 edit 侧：261105 v2 哈希容差会放行「mtime 变、内容同」，
      // 外部改动必须真改字节；writeFile 后拨 mtime 保证与记录值不等（不赌时钟粒度）
      yield* Effect.promise(() => fs.writeFile(filepath, "tampered", "utf-8"))
      const past = new Date(Date.now() - 5000)
      yield* Effect.promise(() => fs.utimes(filepath, past, past))

      const exit = yield* run({ filePath: filepath, content: "stomp" }).pipe(Effect.exit)
      expect(exit._tag).toBe("Failure")

      const content = yield* Effect.promise(() => fs.readFile(filepath, "utf-8"))
      expect(content).toBe("tampered")
    })

    it.instance("工具自己创建的文件可连续覆写", function* () {
      const filepath = path.join((yield* TestInstance).directory, "rewrite.txt")
      yield* run({ filePath: filepath, content: "one" })
      yield* run({ filePath: filepath, content: "two" })

      const content = yield* Effect.promise(() => fs.readFile(filepath, "utf-8"))
      expect(content).toBe("two")
    })
  })

  describe("error handling", () => {
    it.instance("throws error when OS denies write access", function* () {
      const test = yield* TestInstance
      const readonlyPath = path.join(test.directory, "readonly.txt")
      yield* seed(readonlyPath, "test")
      yield* Effect.promise(() => fs.chmod(readonlyPath, 0o444))
      const exit = yield* run({ filePath: readonlyPath, content: "new content" }).pipe(Effect.exit)
      expect(exit._tag).toBe("Failure")
    })
  })
})
