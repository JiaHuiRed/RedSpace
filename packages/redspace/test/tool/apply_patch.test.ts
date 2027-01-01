import { Instruction } from "@/session/instruction"
import { describe, expect } from "bun:test"
import path from "path"
import * as fs from "fs/promises"
import { Cause, Effect, Exit, Fiber, Layer } from "effect"
import { ApplyPatchTool } from "../../src/tool/apply_patch"
import { LSP } from "@/lsp/lsp"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { Format } from "../../src/format"
import { Agent } from "../../src/agent/agent"
import { Bus } from "../../src/bus"
import { Truncate } from "@/tool/truncate"
import { TestInstance } from "../fixture/fixture"
import { SessionID, MessageID } from "../../src/session/schema"
import { pollWithTimeout, testEffect } from "../lib/effect"
import { Permission } from "@/permission"
import { FileTime } from "@/file/time"

const it = testEffect(
  Layer.mergeAll(
    LSP.defaultLayer,
    AppFileSystem.defaultLayer,
    Format.defaultLayer,
    RuntimeFlags.defaultLayer,
    Bus.layer,
    Permission.defaultLayer,
    Truncate.defaultLayer,
    Agent.defaultLayer,
    Instruction.defaultLayer,
  ),
)

const baseCtx = {
  sessionID: SessionID.make("ses_test"), messageID: MessageID.make("msg_test"), callID: "", agent: "build",
  abort: AbortSignal.any([]), messages: [],
  metadata: () => Effect.void,
}

type AskInput = {
  permission: string
  patterns: string[]
  always: string[]
  metadata: {
    diff: string
    filepath: string
    files: Array<{
      filePath: string
      relativePath: string
      type: "add" | "update" | "delete" | "move"
      patch: string
      additions: number
      deletions: number
      movePath?: string
    }>
  }
}

type ToolCtx = typeof baseCtx & {
  ask: (input: AskInput) => Effect.Effect<void>
}

const execute = Effect.fn("ApplyPatchToolTest.execute")(function* (params: { input: string }, ctx: ToolCtx) {
  const tool = yield* (yield* ApplyPatchTool).init()
  return yield* tool.execute(params, ctx)
})

const makeCtx = () => {
  const calls: AskInput[] = []
  const ctx: ToolCtx = {
    ...baseCtx,
    ask: (input) =>
      Effect.sync(() => {
        calls.push(input)
      }),
  }

  return { ctx, calls }
}

const readText = (filepath: string) => Effect.promise(() => fs.readFile(filepath, "utf-8"))
// 260811 cc: delete 与「add 覆盖已有文件」仍有"写前已读"守卫（FileTime），测试铺的文件
// 视同已读；261031 Red 起 update 分支不再校验 FileTime（hunk 上下文匹配即足够）
const writeText = (filepath: string, content: string) =>
  Effect.promise(() => fs.writeFile(filepath, content, "utf-8")).pipe(
    Effect.andThen(FileTime.record(baseCtx.sessionID, filepath)),
  )
const makeDir = (dir: string) => Effect.promise(() => fs.mkdir(dir, { recursive: true }))

const expectFailure = <A, E, R>(effect: Effect.Effect<A, E, R>, message?: string) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(effect)
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit) && message) expect(Cause.pretty(exit.cause)).toContain(message)
  })

const expectReadFailure = (filepath: string) => expectFailure(readText(filepath))

describe("tool.apply_patch freeform", () => {
  it.instance("protected patch targets require approval before any file is changed", () => Effect.gen(function* () {
    const { directory } = yield* TestInstance
    const permission = yield* Permission.Service
    const file = path.join(directory, ".editorconfig")
    const origin = path.join(directory, "origin")
    yield* writeText(file, "old\n")
    yield* writeText(origin, "old\n")
    const ctx = {
      ...baseCtx,
      ask: (req: AskInput) => permission.ask({
        ...req, sessionID: baseCtx.sessionID, ruleset: [{ permission: "*", pattern: "*", action: "allow" }],
      }).pipe(Effect.orDie),
    }
    for (const [target, operation] of [
      [".env.local", "*** Add File: .env.local\n+new"],
      [".editorconfig", "*** Update File: .editorconfig\n@@\n-old\n+new"],
      [".editorconfig", "*** Delete File: .editorconfig"],
      ["biome.json", "*** Update File: origin\n*** Move to: biome.json\n@@\n-old\n+new"],
      [".editorconfig", "*** Update File: .editorconfig\n*** Move to: other\n@@\n-old\n+new"],
    ]) {
      const input = ["*** Begin Patch", "*** Add File: untouched", "+first", operation, "*** End Patch"].join("\n")
      const task = yield* execute({ input }, ctx).pipe(Effect.forkScoped)
      const req = yield* pollWithTimeout(permission.list().pipe(Effect.map((rows) => rows.at(0))), target)
      expect(req.patterns).toContain(target)
      expect(req.always).toEqual([])
      yield* permission.reply({ requestID: req.id, reply: "reject" })
      expect(Exit.isFailure(yield* Fiber.await(task))).toBe(true)
      yield* expectReadFailure(path.join(directory, "untouched"))
      expect(yield* readText(file)).toBe("old\n")
      expect(yield* readText(origin)).toBe("old\n")
    }
  }), { git: true })

  it.instance("a move to the original file cannot delete the source", () => Effect.gen(function* () {
    const { directory } = yield* TestInstance
    const source = path.join(directory, "origin")
    yield* writeText(source, "old\n")
    const input = ["*** Begin Patch", "*** Update File: origin", "*** Move to: ./origin", "@@", "-old", "+new",
      "*** End Patch"].join("\n")
    yield* expectFailure(execute({ input }, makeCtx().ctx), "same file")
    expect(yield* readText(source)).toBe("old\n")
  }))


  for (const scenario of ["changed", "replaced", "move"] as const) {
    it.instance("rechecks the entire patch after approval: " + scenario, () => Effect.gen(function* () {
      const { directory } = yield* TestInstance
      const source = path.join(directory, "origin")
      const dest = path.join(directory, "dest")
      yield* writeText(source, "old\n")
      const { ctx } = makeCtx()
      ctx.ask = (request) => Effect.promise(async () => {
        if (request.permission !== "edit") return
        if (scenario === "move") {
          expect(request.patterns).toContain("dest")
          await fs.writeFile(dest, "newcomer")
        } else if (scenario === "replaced") {
          await fs.rename(source, source + ".saved")
          await fs.writeFile(source, "old\n")
        } else await fs.writeFile(source, "external")
      })
      const input = ["*** Begin Patch", "*** Add File: untouched", "+first", "*** Update File: origin",
        ...(scenario === "move" ? ["*** Move to: dest"] : []), "@@", "-old", "+patched", "*** End Patch"].join("\n")
      yield* expectFailure(execute({ input }, ctx), "while awaiting permission")
      yield* expectReadFailure(path.join(directory, "untouched"))
      expect(yield* readText(source)).toBe(scenario === "changed" ? "external" : "old\n")
      if (scenario === "move") expect(yield* readText(dest)).toBe("newcomer")
    }), { git: true })
  }

  it.live("requires input", function* () {
    const { ctx } = makeCtx()
    yield* expectFailure(execute({ input: "" }, ctx), "input is required")
  })

  it.live("rejects invalid patch format", function* () {
    const { ctx } = makeCtx()
    yield* expectFailure(execute({ input: "invalid patch" }, ctx), "apply_patch verification failed")
  })

  it.live("rejects empty patch", function* () {
    const { ctx } = makeCtx()
    yield* expectFailure(execute({ input: "*** Begin Patch\n*** End Patch" }, ctx), "patch rejected: empty patch")
  })

  it.instance("applies add/update/delete in one patch", function* () {
    const test = yield* TestInstance
    const { ctx, calls } = makeCtx()
    const modifyPath = path.join(test.directory, "modify.txt")
    const deletePath = path.join(test.directory, "delete.txt")
    yield* writeText(modifyPath, "line1\nline2\n")
    yield* writeText(deletePath, "    obsolete\n      indented\n")

    const patchText =
      "*** Begin Patch\n*** Add File: nested/new.txt\n+created\n*** Delete File: delete.txt\n*** Update File: modify.txt\n@@\n-line2\n+changed\n*** End Patch"

    const result = yield* execute({ input: patchText }, ctx)

    expect(result.title).toContain("Success. Updated the following files")
    expect(result.output).toContain("Success. Updated the following files")
    // Strict formatting assertions for slashes
    expect(result.output).toMatch(/A nested\/new\.txt/)
    expect(result.output).toMatch(/D delete\.txt/)
    expect(result.output).toMatch(/M modify\.txt/)
    if (process.platform === "win32") {
      expect(result.output).not.toContain("\\")
    }
    expect(result.metadata.diff).toContain("Index:")
    // 260728 Karina 9dfcde5（260603）起，每个被删除的文件会再单独要一次 "delete" 授权
    // （apply_patch.ts:217-229）。这个 patch 删了一个文件，所以是 2 次：先整体的
    // apply_patch，再逐个删除确认。测试一直停在 1。
    expect(calls.length).toBe(2)
    expect(calls.map((call) => call.permission)).toEqual(["edit", "delete"])

    // Verify permission metadata includes files array for UI rendering
    const permissionCall = calls[0]
    expect(permissionCall.metadata.files).toHaveLength(3)
    expect(permissionCall.metadata.files.map((f) => f.type).sort()).toEqual(["add", "delete", "update"])

    const addFile = permissionCall.metadata.files.find((f) => f.type === "add")
    expect(addFile?.relativePath).toBe("nested/new.txt")
    expect(addFile?.patch).toContain("+created")

    const updateFile = permissionCall.metadata.files.find((f) => f.type === "update")
    expect(updateFile?.patch).toContain("-line2")
    expect(updateFile?.patch).toContain("+changed")
    expect(result.metadata.diff).toContain("-    obsolete\n-      indented")

    expect(yield* readText(path.join(test.directory, "nested", "new.txt"))).toBe("created\n")
    expect(yield* readText(modifyPath)).toBe("line1\nchanged\n")
    yield* expectReadFailure(deletePath)
  }, { git: true })

  it.instance("permission metadata includes move file info", function* () {
    const test = yield* TestInstance
    const { ctx, calls } = makeCtx()
    const original = path.join(test.directory, "old", "name.txt")
    yield* makeDir(path.dirname(original))
    yield* writeText(original, "old content\n")

    const patchText =
      "*** Begin Patch\n*** Update File: old/name.txt\n*** Move to: renamed/dir/name.txt\n@@\n-old content\n+new content\n*** End Patch"

    yield* execute({ input: patchText }, ctx)

    expect(calls.length).toBe(1)
    const permissionCall = calls[0]
    expect(permissionCall.metadata.files).toHaveLength(1)

    const moveFile = permissionCall.metadata.files[0]
    expect(moveFile.type).toBe("move")
    expect(moveFile.relativePath).toBe("renamed/dir/name.txt")
    expect(moveFile.movePath).toBe(path.join(test.directory, "renamed/dir/name.txt"))
    expect(moveFile.patch).toContain("-old content")
    expect(moveFile.patch).toContain("+new content")
  }, { git: true })

  it.instance("distinguishes an unchanged update from a new file in the same patch", function* () {
    const { directory } = yield* TestInstance
    yield* writeText(path.join(directory, "same.txt"), "same\n")
    const input = ["*** Begin Patch", "*** Update File: same.txt", "@@", "-same", "+same",
      "*** Add File: new.txt", "+new", "*** End Patch"].join("\n")
    const result = yield* execute({ input }, makeCtx().ctx)
    expect(result.metadata.files).toMatchObject([{ changed: false }, { changed: true }])
  })

  it.instance("uses hunk order to distinguish repeated lines in one file", function* () {
    const test = yield* TestInstance
    const { ctx } = makeCtx()
    const target = path.join(test.directory, "multi.txt")
    yield* writeText(target, "line1\nsame\nline3\nsame\n")

    const patchText =
      "*** Begin Patch\n*** Update File: multi.txt\n@@\n-same\n+changed2\n@@\n-same\n+changed4\n*** End Patch"

    yield* execute({ input: patchText }, ctx)

    expect(yield* readText(target)).toBe("line1\nchanged2\nline3\nchanged4\n")
  })

  it.instance("stages repeated Update headers and previews only the final change", function* () {
    const { directory } = yield* TestInstance
    const { ctx, calls } = makeCtx()
    const file = path.join(directory, "a.txt")
    yield* writeText(file, "\uFEFFone\ntwo\n")
    const input = ["*** Begin Patch", "*** Update File: a.txt", "@@", "-one", "+interim",
      "*** Update File: ./a.txt", "@@", "-interim", "+ONE", "-two", "+TWO", "*** End Patch"].join("\n")
    const result = yield* execute({ input }, ctx)
    expect(yield* readText(file)).toBe("\uFEFFONE\nTWO\n")
    expect(calls[0].metadata.files).toHaveLength(1)
    expect(calls[0].metadata.diff).not.toContain("interim")
    expect(result.metadata.files).toHaveLength(1)
  })

  // 261031 Red 对齐官方 harness：update 不再要求「本会话先读过」，hunk 上下文匹配即足够
  it.instance("updates a file the session never read", function* () {
    const test = yield* TestInstance
    const { ctx } = makeCtx()
    const unread = path.join(test.directory, "unread.txt")
    // 绕过 writeText（它会记录已读），模拟由外部命令落盘的文件
    yield* Effect.promise(() => fs.writeFile(unread, "external\n", "utf-8"))

    const patchText = "*** Begin Patch\n*** Update File: unread.txt\n@@\n-external\n+patched\n@@\n*** End Patch"
    const result = yield* execute({ input: patchText }, ctx)

    expect(result.output).toContain("M unread.txt")
    expect(yield* readText(unread)).toBe("patched\n")
  })

  // delete 整文件移除没有上下文可校验，写前已读守卫保留；任一文件被拒则整批不落盘
  it.instance("rejects deleting an unread file and writes nothing (all-or-nothing)", function* () {
    const test = yield* TestInstance
    const { ctx } = makeCtx()
    const read = path.join(test.directory, "read.txt")
    const unread = path.join(test.directory, "unread.txt")
    yield* writeText(read, "ok\n")
    yield* Effect.promise(() => fs.writeFile(unread, "external\n", "utf-8"))

    const patchText =
      "*** Begin Patch\n*** Update File: read.txt\n@@\n-ok\n+changed\n@@\n*** Delete File: unread.txt\n*** End Patch"

    yield* expectFailure(execute({ input: patchText }, ctx), "must read file")

    // 校验阶段整体拦截：连已读的那个文件也不该被写
    expect(yield* readText(read)).toBe("ok\n")
    expect(yield* readText(unread)).toBe("external\n")
  })

  it.instance("does not invent a first-line diff for BOM files", function* () {
    const test = yield* TestInstance
    const { ctx, calls } = makeCtx()
    const bom = String.fromCharCode(0xfeff)
    const target = path.join(test.directory, "example.cs")
    yield* writeText(target, `${bom}using System;\n\nclass Test {}\n`)

    const patchText =
      "*** Begin Patch\n*** Update File: example.cs\n@@\n class Test {}\n+class Next {}\n*** End Patch"

    yield* execute({ input: patchText }, ctx)

    expect(calls.length).toBe(1)
    const shown = calls[0].metadata.files[0]?.patch ?? ""
    expect(shown).not.toContain(bom)
    expect(shown).not.toContain("-using System;")
    expect(shown).not.toContain("+using System;")

    const content = yield* readText(target)
    expect(content.charCodeAt(0)).toBe(0xfeff)
    expect(content.slice(1)).toBe("using System;\n\nclass Test {}\nclass Next {}\n")
  })

  it.instance("inserts lines with insert-only hunk", function* () {
    const test = yield* TestInstance
    const { ctx } = makeCtx()
    const target = path.join(test.directory, "insert_only.txt")
    yield* writeText(target, "alpha\nomega\n")

    const patchText = "*** Begin Patch\n*** Update File: insert_only.txt\n@@\n alpha\n+beta\n omega\n*** End Patch"

    yield* execute({ input: patchText }, ctx)

    expect(yield* readText(target)).toBe("alpha\nbeta\nomega\n")

    const insert = "*** Begin Patch\n*** Update File: insert_only.txt\n@@ beta\n+gamma\n@@\n+tail\n*** End Patch"
    yield* execute({ input: insert }, ctx)
    expect(yield* readText(target)).toBe("alpha\nbeta\ngamma\nomega\ntail\n")
  })

  it.instance("appends trailing newline on update", function* () {
    const test = yield* TestInstance
    const { ctx } = makeCtx()
    const target = path.join(test.directory, "no_newline.txt")
    yield* writeText(target, "no newline at end")

    const patchText =
      "*** Begin Patch\n*** Update File: no_newline.txt\n@@\n-no newline at end\n+first line\n+second line\n*** End Patch"

    yield* execute({ input: patchText }, ctx)

    const contents = yield* readText(target)
    expect(contents.endsWith("\n")).toBe(true)
    expect(contents).toBe("first line\nsecond line\n")
  })

  it.instance("moves file to a new directory", function* () {
    const test = yield* TestInstance
    const { ctx } = makeCtx()
    const original = path.join(test.directory, "old", "name.txt")
    yield* makeDir(path.dirname(original))
    yield* writeText(original, "old content\n")

    const patchText =
      "*** Begin Patch\n*** Update File: old/name.txt\n*** Move to: renamed/dir/name.txt\n@@\n-old content\n+new content\n*** End Patch"

    yield* execute({ input: patchText }, ctx)

    const moved = path.join(test.directory, "renamed", "dir", "name.txt")
    yield* expectReadFailure(original)
    expect(yield* readText(moved)).toBe("new content\n")
  })

  it.instance("a move onto an existing file refuses the whole patch before writing", function* () {
    const test = yield* TestInstance
    const { ctx } = makeCtx()
    const original = path.join(test.directory, "old", "name.txt")
    const destination = path.join(test.directory, "renamed", "dir", "name.txt")
    yield* makeDir(path.dirname(original))
    yield* makeDir(path.dirname(destination))
    yield* writeText(original, "from\n")
    yield* Effect.promise(() => fs.writeFile(destination, "existing\n"))

    const patchText =
      "*** Begin Patch\n*** Add File: earlier.txt\n+first\n*** Update File: old/name.txt\n*** Move to: renamed/dir/name.txt\n@@\n-from\n+new\n*** End Patch"

    yield* expectFailure(execute({ input: patchText }, ctx), "destination already exists")
    yield* expectReadFailure(path.join(test.directory, "earlier.txt"))
    expect(yield* readText(original)).toBe("from\n")
    expect(yield* readText(destination)).toBe("existing\n")
  })

  it.instance("adds file overwriting existing file", function* () {
    const test = yield* TestInstance
    const { ctx, calls } = makeCtx()
    const target = path.join(test.directory, "duplicate.txt")
    yield* writeText(target, "")

    const patchText = "*** Begin Patch\n*** Add File: duplicate.txt\n+new content\n*** End Patch"

    const result = yield* execute({ input: patchText }, ctx)
    expect(calls[0].metadata.files[0].type).toBe("update")
    expect(result.output).toContain("M duplicate.txt")
    expect(yield* readText(target)).toBe("new content\n")
  })

  it.instance("reports only confirmed changes when a later write fails", function* () {
    const fs = yield* AppFileSystem.Service
    const { directory } = yield* TestInstance
    const input = "*** Begin Patch\n*** Add File: a\n+1\n*** Add File: b\n+2\n*** Add File: c\n+3\n*** End Patch"
    const exit = yield* execute({ input }, makeCtx().ctx).pipe(
      Effect.provideService(AppFileSystem.Service, {
        ...fs,
        writeFileString: (file, ...args) =>
          path.basename(file) === "b" ? Effect.die(new Error("disk full")) : fs.writeFileString(file, ...args),
      }),
      Effect.exit,
    )
    if (Exit.isSuccess(exit)) throw new Error("Expected failure")
    expect(Cause.pretty(exit.cause)).toContain('Written: "a"\nWrite unconfirmed: "b"\nNot started: "c"\ndisk full')
    expect(yield* readText(path.join(directory, "a"))).toBe("1\n")
    yield* expectReadFailure(path.join(directory, "c"))
  }, { git: true })

  it.instance("rejects update when target file is missing", function* () {
    const { ctx } = makeCtx()
    const patchText = "*** Begin Patch\n*** Update File: missing.txt\n@@\n-nope\n+better\n*** End Patch"

    yield* expectFailure(
      execute({ input: patchText }, ctx),
      "apply_patch verification failed: Failed to read file to update",
    )
  })

  it.instance("rejects delete when file is missing", function* () {
    const { ctx } = makeCtx()
    const patchText = "*** Begin Patch\n*** Delete File: missing.txt\n*** End Patch"

    yield* expectFailure(execute({ input: patchText }, ctx))
  })

  it.instance("rejects delete when target is a directory", function* () {
    const test = yield* TestInstance
    const { ctx } = makeCtx()
    yield* makeDir(path.join(test.directory, "dir"))

    const patchText = "*** Begin Patch\n*** Delete File: dir\n*** End Patch"

    yield* expectFailure(execute({ input: patchText }, ctx))
  })

  it.instance("rejects invalid hunk header", function* () {
    const { ctx } = makeCtx()
    const patchText = "*** Begin Patch\n*** Frobnicate File: foo\n*** End Patch"

    yield* expectFailure(execute({ input: patchText }, ctx), "apply_patch verification failed")
  })

  it.instance("rejects update with missing context", function* () {
    const test = yield* TestInstance
    const { ctx } = makeCtx()
    const target = path.join(test.directory, "modify.txt")
    yield* writeText(target, "line1\nline2\n")

    const patchText = "*** Begin Patch\n*** Update File: modify.txt\n@@\n-missing\n+changed\n*** End Patch"

    yield* expectFailure(execute({ input: patchText }, ctx), "apply_patch verification failed")
    expect(yield* readText(target)).toBe("line1\nline2\n")
  })

  it.instance("verification failure leaves no side effects", function* () {
    const test = yield* TestInstance
    const { ctx } = makeCtx()
    const file = path.join(test.directory, "a")
    yield* writeText(file, "old\n")
    for (const body of [
      "*** Update File: missing.txt\n@@\n-old\n+new",
      "*** Updte File: a\n@@\n-old\n+new",
      "*** Update File: a\n@@\n-old\nnew",
      "*** Update File: a\n*** Move to: ",
      "*** Update File: a\n*** Move to: ./created.txt\n@@\n-old\n+new",
    ]) {
      const input = ["*** Begin Patch", "*** Add File: created.txt", "+hello", body, "*** End Patch"].join("\n")
      yield* expectFailure(execute({ input }, ctx), "verification failed")
    }
    expect(yield* readText(file)).toBe("old\n")
    yield* expectReadFailure(path.join(test.directory, "created.txt"))
  })

  it.instance("supports end of file anchor", function* () {
    const test = yield* TestInstance
    const { ctx } = makeCtx()
    const target = path.join(test.directory, "tail.txt")
    yield* writeText(target, "alpha\nlast\n")

    const patchText = "*** Begin Patch\n*** Update File: tail.txt\n@@\n-last\n+end\n*** End of File\n*** End Patch"

    yield* execute({ input: patchText }, ctx)
    expect(yield* readText(target)).toBe("alpha\nend\n")
  })

  it.instance("rejects missing second chunk context", function* () {
    const test = yield* TestInstance
    const { ctx } = makeCtx()
    const target = path.join(test.directory, "two_chunks.txt")
    yield* writeText(target, "a\nb\nc\nd\n")

    const patchText = "*** Begin Patch\n*** Update File: two_chunks.txt\n@@\n-b\n+B\n\n-d\n+D\n*** End Patch"

    yield* expectFailure(execute({ input: patchText }, ctx))
    expect(yield* readText(target)).toBe("a\nb\nc\nd\n")
  })

  it.instance("reports ambiguous lines before writing and accepts a distinguishing @@ header", function* () {
    const test = yield* TestInstance
    const { ctx, calls } = makeCtx()
    const target = path.join(test.directory, "multi_ctx.txt")
    const original = "fn a\nx=10\ny=2\nfn b\nx=10\ny=20\n"
    yield* writeText(target, original)

    const patchText = "*** Begin Patch\n*** Update File: multi_ctx.txt\n@@ fn b\n-x=10\n+x=11\n*** End Patch"

    yield* expectFailure(execute({ input: patchText.replace("@@ fn b", "@@") }, ctx), "lines 2, 5")
    expect(calls).toHaveLength(0)
    expect(yield* readText(target)).toBe(original)
    yield* execute({ input: patchText }, ctx)
    expect(yield* readText(target)).toBe("fn a\nx=10\ny=2\nfn b\nx=11\ny=20\n")
  })

  it.instance("EOF anchor matches from end of file first", function* () {
    const test = yield* TestInstance
    const { ctx } = makeCtx()
    const target = path.join(test.directory, "eof_anchor.txt")
    yield* writeText(target, "start\nmarker\nend\nmiddle\nmarker\nend\n")

    // With EOF anchor, should match the LAST "marker" line, not the first
    const patchText =
      "*** Begin Patch\n*** Update File: eof_anchor.txt\n@@\n-marker\n-end\n+marker-changed\n+end\n*** End of File\n*** End Patch"

    yield* execute({ input: patchText }, ctx)
    // First marker unchanged, second marker changed
    expect(yield* readText(target)).toBe("start\nmarker\nend\nmiddle\nmarker-changed\nend\n")
  })

  it.instance("parses heredoc-wrapped patch", function* () {
    const test = yield* TestInstance
    const { ctx } = makeCtx()
    const patchText = `cat <<'EOF'
*** Begin Patch
*** Add File: heredoc_test.txt
+heredoc content
*** End Patch
EOF`

    yield* execute({ input: patchText }, ctx)
    expect(yield* readText(path.join(test.directory, "heredoc_test.txt"))).toBe("heredoc content\n")
  })

  it.instance("parses heredoc-wrapped patch without cat", function* () {
    const test = yield* TestInstance
    const { ctx } = makeCtx()
    const patchText = `<<EOF
*** Begin Patch
*** Add File: heredoc_no_cat.txt
+no cat prefix
*** End Patch
EOF`

    yield* execute({ input: patchText }, ctx)
    expect(yield* readText(path.join(test.directory, "heredoc_no_cat.txt"))).toBe("no cat prefix\n")
  })

  it.instance("matches with trailing whitespace differences", function* () {
    const test = yield* TestInstance
    const { ctx } = makeCtx()
    const target = path.join(test.directory, "trailing_ws.txt")
    // File has trailing spaces on some lines
    yield* writeText(target, "line1  \nline2\nline3   \n")

    // Patch doesn't have trailing spaces - should still match via rstrip pass
    const patchText = "*** Begin Patch\n*** Update File: trailing_ws.txt\n@@\n-line2\n+changed\n*** End Patch"

    yield* execute({ input: patchText }, ctx)
    expect(yield* readText(target)).toBe("line1  \nchanged\nline3   \n")
  })

  it.instance("matches with leading whitespace differences", function* () {
    const test = yield* TestInstance
    const { ctx } = makeCtx()
    const target = path.join(test.directory, "leading_ws.txt")
    // File has leading spaces
    yield* writeText(target, "  line1\nline2\n  line3\n")

    // Patch without leading spaces - should match via trim pass
    const patchText = "*** Begin Patch\n*** Update File: leading_ws.txt\n@@\n-line2\n+changed\n*** End Patch"

    yield* execute({ input: patchText }, ctx)
    expect(yield* readText(target)).toBe("  line1\nchanged\n  line3\n")
  })

  it.instance("matches with Unicode punctuation differences", function* () {
    const test = yield* TestInstance
    const { ctx } = makeCtx()
    const target = path.join(test.directory, "unicode.txt")
    // File has fancy Unicode quotes (U+201C, U+201D) and em-dash (U+2014)
    const leftQuote = "\u201C"
    const rightQuote = "\u201D"
    const emDash = "\u2014"
    yield* writeText(target, `He said ${leftQuote}hello${rightQuote}\nsome${emDash}dash\nend\n`)

    // Patch uses ASCII equivalents - should match via normalized pass
    // The replacement uses ASCII quotes from the patch (not preserving Unicode)
    const patchText =
      '*** Begin Patch\n*** Update File: unicode.txt\n@@\n-He said "hello"\n+He said "hi"\n*** End Patch'

    yield* execute({ input: patchText }, ctx)
    // Result has ASCII quotes because that's what the patch specifies
    expect(yield* readText(target)).toBe(`He said "hi"\nsome${emDash}dash\nend\n`)
  })
})
