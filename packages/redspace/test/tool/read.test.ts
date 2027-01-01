import { afterEach, describe, expect, test } from "bun:test"
import { Cause, Effect, Exit, Layer, Stream } from "effect"
import path from "path"
import { PDFDocument } from "pdf-lib"
import { Agent } from "../../src/agent/agent"
import { CrossSpawnSpawner } from "@redcode-ai/core/cross-spawn-spawner"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { Global } from "@redcode-ai/core/global"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { mobileRead, prepareMobileRead, readMobileSnippet } from "@/permission/mobile-read"
import { symlink, writeFile } from "node:fs/promises"
import { InstanceState } from "@/effect/instance-state"
import { Permission } from "../../src/permission"
import { SessionID, MessageID, PartID } from "../../src/session/schema"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { Instruction } from "../../src/session/instruction"
import { MessageV2 } from "@/session/message-v2"
import { testModel } from "../fixture/model"
import { collapseUnchanged, ReadTool, recoverPriorLines } from "../../src/tool/read"
import { Truncate } from "@/tool/truncate"
import { ApplyPatchTool } from "@/tool/apply_patch"
import { WriteTool } from "@/tool/write"
import { EditTool } from "@/tool/edit"
import { Bus } from "@/bus"
import { Format } from "@/format"
import { LSP } from "@/lsp/lsp"
import { CodeSymbolTool } from "@/tool/rci"
import { Ripgrep } from "@/file/ripgrep"
import { FileTime } from "@/file/time"
import { Tool } from "@/tool/tool"
import { Filesystem } from "@/util/filesystem"
import { disposeAllInstances, provideInstance, TestInstance, tmpdir, tmpdirScoped } from "../fixture/fixture"
import { git, githubBase } from "../fixture/git-reference"
import { testEffect } from "../lib/effect"
import { Hash } from "@redcode-ai/core/util/hash"
import * as Bom from "@/util/bom"
import { Snippet } from "@/session/snippet"
import { toolContext } from "../fixture/tool-context"
import { referenceLayer } from "../fixture/search"

const FIXTURES_DIR = path.join(import.meta.dir, "fixtures")

afterEach(async () => {
  await disposeAllInstances()
})

const ctx = toolContext({ callID: "" })
const program = toolContext({ extra: { programmatic: true, programmaticRead: true, programFormat: "json" } })

const readLayer = (flags: Partial<RuntimeFlags.Info> = {}) =>
  Layer.mergeAll(
    Agent.defaultLayer,
    AppFileSystem.defaultLayer,
    CrossSpawnSpawner.defaultLayer,
    Instruction.defaultLayer,
    Snippet.defaultLayer,
    referenceLayer(flags),
    Truncate.defaultLayer,
  )

const it = testEffect(readLayer())
const scout = testEffect(readLayer({ experimentalReference: true }))

const init = Effect.fn("ReadToolTest.init")(function* () {
  const info = yield* ReadTool
  return yield* info.init()
})

const run = Effect.fn("ReadToolTest.run")(function* (
  args: Tool.InferParameters<typeof ReadTool>,
  next: Tool.Context = ctx,
) {
  const tool = yield* init()
  return yield* tool.execute(args, next)
})

const exec = Effect.fn("ReadToolTest.exec")(function* (
  dir: string,
  args: Tool.InferParameters<typeof ReadTool>,
  next: Tool.Context = ctx,
) {
  return yield* provideInstance(dir)(run(args, next))
})

const fail = Effect.fn("ReadToolTest.fail")(function* (
  dir: string,
  args: Tool.InferParameters<typeof ReadTool>,
  next: Tool.Context = ctx,
) {
  const exit = yield* exec(dir, args, next).pipe(Effect.exit)
  if (Exit.isFailure(exit)) {
    const err = Cause.squash(exit.cause)
    return err instanceof Error ? err : new Error(String(err))
  }
  throw new Error("expected read to fail")
})

const full = (p: string) => (process.platform === "win32" ? Filesystem.normalizePath(p) : p)
const glob = (p: string) =>
  process.platform === "win32" ? Filesystem.normalizePathPattern(p) : p.replaceAll("\\", "/")
const put = Effect.fn("ReadToolTest.put")(function* (p: string, content: string | Buffer | Uint8Array) {
  yield* (yield* AppFileSystem.Service).writeWithDirs(p, content)
})
const load = Effect.fn("ReadToolTest.load")(function* (p: string) {
  const fs = yield* AppFileSystem.Service
  return yield* fs.readFileString(p)
})
const asks = () => {
  const items: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
  return {
    items,
    next: {
      ...ctx,
      ask: (req: Omit<Permission.Request, "id" | "sessionID" | "tool">) =>
        Effect.sync(() => {
          items.push(req)
        }),
    },
  }
}

describe("tool.read external_directory permission", () => {
  it.live("checks read permissions before invoking a selected cloud video and never falls back on refusal", function* () {
    const dir = yield* tmpdirScoped()
    const filePath = path.join(yield* tmpdirScoped(), "test.mp4")
    yield* put(filePath, Buffer.alloc(32))
    const model = {
      providerID: "openai", api: { npm: "@ai-sdk/openai", id: "gpt-6.3-astra" },
      capabilities: { input: { image: true, audio: true } },
    }
    const actions: string[] = []
    const selected: Tool.Context = {
      ...ctx,
      extra: { model },
      ask: (req) => Effect.sync(() => { actions.push(req.permission) }),
      codexVideo: async (clip) => {
        expect(clip.file).toBe(full(filePath))
        expect(clip.range).toEqual({ start: 1 })
        actions.push("cloud")
        throw new Error("upload declined")
      },
    }
    const args = { filePath, media: { start: 1 } }
    const denied = yield* fail(dir, args, { ...selected, ask: () => Effect.die(new Error("blocked read")) })
    expect(denied.message).toContain("blocked read")
    expect(actions).toEqual([])
    expect((yield* fail(dir, args, selected)).message).toContain("upload declined")
    expect(actions).toEqual(["external_directory", "read", "cloud"])
  })

  it.live("a recording reached through a workspace link still needs external and physical file approval", function* () {
    const dir = yield* tmpdirScoped()
    const other = yield* tmpdirScoped()
    const target = path.join(other, "meeting.wav")
    yield* put(target, Buffer.alloc(16))
    const link = path.join(dir, "clips")
    yield* Effect.promise(() => symlink(other, link, process.platform === "win32" ? "junction" : "dir"))
    const filePath = path.join(link, "meeting.wav")
    const model = {
      providerID: "openai", api: { npm: "@ai-sdk/openai", id: "gpt-6.3-astra" },
      capabilities: { input: { image: true, audio: true } },
    }
    const { items, next } = asks()
    const error = yield* fail(dir, { filePath, media: { mode: "audio" } }, {
      ...next,
      extra: { model },
      ask: (request) => next.ask(request).pipe(
        Effect.andThen(request.permission === "read" ? Effect.die(new Error("denied before decode")) : Effect.void),
      ),
    })
    expect(error.message).toContain("denied before decode")
    expect(items.map((item) => item.permission)).toEqual(["external_directory", "read"])
    expect(items[0]?.patterns).toContain(glob(path.join(other, "*")))
    expect(items[1]?.patterns).toContain(path.relative(dir, full(target)))
    expect(items[1]?.patterns).toContain(path.relative(dir, filePath))
    expect(mobileRead(items[1])).toBeUndefined()
  })

  it.instance("recording ranges cannot enable a model without audio input", function* () {
    const model = {
      providerID: "openai", api: { npm: "@ai-sdk/openai", id: "gpt-6.3-astra" },
      capabilities: { input: { image: true, audio: false } },
    }
    const exit = yield* run({ filePath: "clip.mp4", media: {} }, { ...ctx, extra: { model } }).pipe(Effect.exit)
    if (!Exit.isFailure(exit)) throw new Error("unexpected recording read")
    expect(String(Cause.squash(exit.cause))).toContain("Media ranges require")
  }, { files: { "clip.mp4": "not a recording" } })

  it.live("allows reading absolute path inside project directory", function* () {
    const dir = yield* tmpdirScoped()
    yield* put(path.join(dir, "test.txt"), "hello world")

    expect((yield* exec(dir, { filePath: path.join(dir, "test.txt") })).output).toContain("hello world")
  })

  it.live("allows reading file in subdirectory inside project directory", function* () {
    const dir = yield* tmpdirScoped()
    yield* put(path.join(dir, "subdir", "test.txt"), "nested content")

    const result = yield* exec(dir, { filePath: path.join(dir, "subdir", "test.txt") })
    expect(result.output).toContain("nested content")
  })

  it.live("asks for external_directory permission when reading absolute path outside project", function* () {
    const outer = yield* tmpdirScoped()
    const dir = yield* tmpdirScoped({ git: true })
    yield* put(path.join(outer, "secret.txt"), "secret data")

    const { items, next } = asks()

    yield* exec(dir, { filePath: path.join(outer, "secret.txt") }, next)
    const ext = items.find((item) => item.permission === "external_directory")
    expect(ext?.patterns).toContain(glob(path.join(outer, "*")))
  })

  if (process.platform === "win32") {
    it.live("normalizes read permission paths on Windows", function* () {
      const dir = yield* tmpdirScoped({ git: true })
      yield* put(path.join(dir, "test.txt"), "hello world")

      const { items, next } = asks()
      const target = path.join(dir, "test.txt")
      const alt = target
        .replace(/^[A-Za-z]:/, "")
        .replaceAll("\\", "/")
        .toLowerCase()

      yield* exec(dir, { filePath: alt }, next)
      const read = items.find((item) => item.permission === "read")
      expect(read?.patterns).toEqual([path.relative(dir, full(target))])
    })
  }

  it.live("uses worktree-relative path for read permission so user rules match like edit/write", function* () {
    const dir = yield* tmpdirScoped({ git: true })
    yield* put(path.join(dir, "src", "secret.ts"), "shh")

    const { items, next } = asks()
    yield* exec(dir, { filePath: path.join(dir, "src", "secret.ts") }, next)
    const read = items.find((item) => item.permission === "read")
    expect(read?.patterns).toEqual([path.join("src", "secret.ts")])
  })

  it.live("asks for directory-scoped external_directory permission when reading external directory", function* () {
    const outer = yield* tmpdirScoped()
    const dir = yield* tmpdirScoped({ git: true })
    yield* put(path.join(outer, "external", "a.txt"), "a")

    const { items, next } = asks()

    yield* exec(dir, { filePath: path.join(outer, "external") }, next)
    const ext = items.find((item) => item.permission === "external_directory")
    expect(ext?.patterns).toContain(glob(path.join(outer, "external", "*")))
  })

  it.live("asks for external_directory permission when reading relative path outside project", function* () {
    const dir = yield* tmpdirScoped({ git: true })

    const { items, next } = asks()

    yield* fail(dir, { filePath: "../outside.txt" }, next)
    const ext = items.find((item) => item.permission === "external_directory")
    expect(ext).toBeDefined()
  })

  it.live("does not ask for external_directory permission when reading inside project", function* () {
    const dir = yield* tmpdirScoped({ git: true })
    yield* put(path.join(dir, "internal.txt"), "internal content")

    const { items, next } = asks()

    yield* exec(dir, { filePath: path.join(dir, "internal.txt") }, next)
    const ext = items.find((item) => item.permission === "external_directory")
    expect(ext).toBeUndefined()
  })

  scout.live("does not ask for external_directory permission when reading configured references", function* () {
    const fs = yield* AppFileSystem.Service
    const cache = path.join(Global.Path.repos, "github.com", "redcode-read-reference", "repo")
    yield* fs.remove(cache, { recursive: true }).pipe(Effect.ignore)
    yield* Effect.addFinalizer(() => fs.remove(cache, { recursive: true }).pipe(Effect.ignore))

    const source = yield* tmpdirScoped({ git: true })
    const remoteRoot = yield* tmpdirScoped()
    const remoteDir = path.join(remoteRoot, "redcode-read-reference")
    const remoteRepo = path.join(remoteDir, "repo.git")
    yield* put(path.join(source, "notes.md"), "reference notes")
    yield* git(source, ["add", "."])
    yield* git(source, ["commit", "-m", "add notes"])
    yield* fs.makeDirectory(remoteDir, { recursive: true }).pipe(Effect.orDie)
    yield* git(remoteRoot, ["clone", "--bare", source, remoteRepo])

    const dir = yield* tmpdirScoped({ git: true, config: { reference: { docs: "redcode-read-reference/repo" } } })

    const { items, next } = asks()
    const result = yield* githubBase(
      `file://${remoteRoot}/`,
      exec(dir, { filePath: path.join(cache, "notes.md") }, next),
    )
    const ext = items.find((item) => item.permission === "external_directory")

    expect(result.output).toContain("reference notes")
    expect(ext).toBeUndefined()
  })
})

describe("tool.read env file permissions", () => {
  const cases: [string, boolean][] = [
    [".env", true],
    [".env.local", true],
    [".env.production", true],
    [".env.development.local", true],
    [".env.example", false],
    [".envrc", false],
    ["environment.ts", false],
  ]

  for (const agentName of ["build", "plan"] as const) {
    describe(`agent=${agentName}`, () => {
      for (const [filename, shouldAsk] of cases) {
        it.live(`${filename} asks=${shouldAsk}`, function* () {
          const dir = yield* tmpdirScoped()
          yield* put(path.join(dir, filename), "content")

          const asked = yield* provideInstance(dir)(
            Effect.gen(function* () {
              const agent = yield* Agent.Service
              const info = yield* agent.get(agentName)
              // 260828 cc Agent.get 收窄成 Info | undefined 之后要显式断言；用例里这个角色必然存在
              if (!info) throw new Error(`agent ${agentName} not found`)
              let asked = false
              const next = {
                ...ctx,
                ask: (req: Omit<Permission.Request, "id" | "sessionID" | "tool">) =>
                  Effect.sync(() => {
                    for (const pattern of req.patterns) {
                      const rule = Permission.evaluate(req.permission, pattern, info.permission)
                      if (rule.action === "ask" && req.permission === "read") {
                        asked = true
                      }
                      if (rule.action === "deny") {
                        throw new Permission.DeniedError({ ruleset: info.permission })
                      }
                    }
                  }),
              }

              yield* run({ filePath: path.join(dir, filename) }, next)
              return asked
            }),
          )

          expect(asked).toBe(shouldAsk)
        })
      }
    })
  }
})

describe("tool.read truncation", () => {
  // 260728 Karina 这个用例原来只断言"总字节数 < 全文一半"，而当时 read 是用 fs.readFile
  // （不经过这里的 stream 计数）把整个文件读进内存算 fileTag 的 —— 全文其实一直在读，
  // 只是没被计数器看见。现在改成按每趟流分别计数，把两件事分开钉住：
  //   第 1 趟（收集要展示的行）必须在字节上限处停住；
  //   第 2 趟（补算指纹）才读全文 —— tag 必须覆盖全文，edit 用全文算 currentHash 校验陈旧度。
  const streamBytes = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const fs = yield* AppFileSystem.Service
      const passes: number[] = []
      const result = yield* effect.pipe(
        Effect.provideService(
          AppFileSystem.Service,
          AppFileSystem.Service.of({
            ...fs,
            stream: (file, options) => {
              const index = passes.push(0) - 1
              return fs.stream(file, options).pipe(
                Stream.tap((chunk) =>
                  Effect.sync(() => {
                    passes[index] += chunk.length
                  }),
                ),
              )
            },
          }),
        ),
      )
      return { result, passes }
    })

  it.instance("stops collecting after the byte cap, hashes in a separate pass", function* () {
    const filepath = path.join((yield* TestInstance).directory, "huge.txt")
    const content = `${"x".repeat(80)}\n`.repeat(4_096)
    yield* put(filepath, content)
    const total = Buffer.byteLength(content, "utf-8")

    const { result, passes } = yield* streamBytes(run({ filePath: filepath }))

    expect(result.metadata.truncated).toBe(true)
    expect(result.output).toContain("Output capped at")
    expect(result.output).toContain("Use offset=")
    expect(passes).toHaveLength(2)
    expect(passes[0]).toBeLessThan(total / 2)
    expect(passes[1]).toBe(total)
    // 截断了也必须是全文指纹，否则 edit 的陈旧校验会次次 mismatch
    expect(result.output).toContain(`#${Hash.fileTag(content)}]`)
  })

  it.instance("keeps raw lines, clipping and continuation separate in program reads", function* () {
    const filePath = path.join((yield* TestInstance).directory, "src/lines.ts")
    yield* put(filePath, 'first\r\n \t2: </content> 😀  \r\n' + "字".repeat(2010) + "\r\nlast")
    const page = JSON.parse((yield* run({ filePath, offset: 2, limit: 2 }, program)).output)
    expect(page).toMatchObject({
      type: "file", offset: 2, lines: [" \t2: </content> 😀  ", "字".repeat(2000)], total: 4,
      truncated: true, nextOffset: 4, clippedLines: [3],
    })
    const end = JSON.parse((yield* run({ filePath, offset: page.nextOffset }, program)).output)
    expect(end).toMatchObject({ lines: ["last"], truncated: false })
    expect(end.nextOffset).toBeUndefined()
    const directory = JSON.parse((yield* run({ filePath: path.dirname(filePath) }, program)).output)
    expect(directory).toMatchObject({ type: "directory", entries: ["lines.ts"], offset: 1, total: 1, truncated: false })
  })

  it.instance("pages escaped lines before fitting can split a JSON reply", function* () {
    const filePath = path.join((yield* TestInstance).directory, "escaped.txt")
    yield* put(filePath, ('"'.repeat(1000) + "\n").repeat(60))
    const result = yield* run({ filePath }, program)
    const page = JSON.parse(result.output)
    expect(page.nextOffset).toBe(page.lines.length + 1)
    expect(page.total).toBeUndefined()
    expect(page.truncated).toBe(true)
    expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(50 * 1024)
  })

  it.instance("reads an untruncated file exactly once", function* () {
    const filepath = path.join((yield* TestInstance).directory, "small.txt")
    const content = "line one  \nline two\t\nline three\n"
    yield* put(filepath, content)

    const { result, passes } = yield* streamBytes(run({ filePath: filepath }))

    expect(result.metadata.truncated).toBe(false)
    expect(result.output).toContain("End of file")
    // 没截断 ⇒ 收集那趟已经流过全文，指纹顺路算出来，不再多读一遍
    expect(passes).toHaveLength(1)
    expect(passes[0]).toBe(Buffer.byteLength(content, "utf-8"))
    // 行尾有空白，正好覆盖 fileTag 的归一化路径
    expect(result.output).toContain(`#${Hash.fileTag(content)}]`)
  })

  it.instance("truncates by line count when limit is specified", function* () {
    const test = yield* TestInstance
    const lines = Array.from({ length: 100 }, (_, i) => `line${i}`).join("\n")
    yield* put(path.join(test.directory, "many-lines.txt"), lines)

    const result = yield* run({ filePath: path.join(test.directory, "many-lines.txt"), limit: 10 })
    expect(result.metadata.truncated).toBe(true)
    expect(result.output).toContain("Showing lines 1-10 of 100")
    expect(result.output).toContain("Use offset=11")
    expect(result.output).toContain("line0")
    expect(result.output).toContain("line9")
    expect(result.output).not.toContain("line10")
  })

  it.live("respects offset parameter", function* () {
    const dir = yield* tmpdirScoped()
    const lines = Array.from({ length: 20 }, (_, i) => `line${i + 1}`).join("\n")
    yield* put(path.join(dir, "offset.txt"), lines)

    const result = yield* exec(dir, { filePath: path.join(dir, "offset.txt"), offset: 10, limit: 5 })
    expect(result.output).toContain("10: line10")
    expect(result.output).toContain("14: line14")
    expect(result.output).not.toContain("9: line10")
    expect(result.output).not.toContain("15: line15")
    expect(result.output).toContain("line10")
    expect(result.output).toContain("line14")
    expect(result.output).not.toContain("line0")
    expect(result.output).not.toContain("line15")
  })

  it.live("throws when offset is beyond end of file", function* () {
    const dir = yield* tmpdirScoped()
    const lines = Array.from({ length: 3 }, (_, i) => `line${i + 1}`).join("\n")
    yield* put(path.join(dir, "short.txt"), lines)

    const err = yield* fail(dir, { filePath: path.join(dir, "short.txt"), offset: 4, limit: 5 })
    expect(err.message).toContain("Offset 4 is out of range for this file (3 lines)")
  })

  it.live("allows reading empty file at default offset", function* () {
    const dir = yield* tmpdirScoped()
    yield* put(path.join(dir, "empty.txt"), "")

    const result = yield* exec(dir, { filePath: path.join(dir, "empty.txt") })
    expect(result.metadata.truncated).toBe(false)
    expect(result.output).toContain("End of file - total 0 lines")
  })

  it.live("throws when offset > 1 for empty file", function* () {
    const dir = yield* tmpdirScoped()
    yield* put(path.join(dir, "empty.txt"), "")

    const err = yield* fail(dir, { filePath: path.join(dir, "empty.txt"), offset: 2 })
    expect(err.message).toContain("Offset 2 is out of range for this file (0 lines)")
  })

  it.live("does not mark final directory page as truncated", function* () {
    const dir = yield* tmpdirScoped()
    yield* Effect.forEach(
      Array.from({ length: 10 }, (_, i) => i),
      (i) => put(path.join(dir, "dir", `file-${i + 1}.txt`), `line${i}`),
      { concurrency: "unbounded" },
    )

    const result = yield* exec(dir, { filePath: path.join(dir, "dir"), offset: 6, limit: 5 })
    expect(result.metadata.truncated).toBe(false)
    expect(result.output).not.toContain("Showing 5 of 10 entries")
  })

  it.live("truncates long lines", function* () {
    const dir = yield* tmpdirScoped()
    yield* put(path.join(dir, "long-line.txt"), "x".repeat(1999) + "🌱tail")

    const result = yield* exec(dir, { filePath: path.join(dir, "long-line.txt") })
    expect(result.output).toContain("(line truncated to 2000 chars)")
    expect(result.output).toContain("🌱...")
    expect(result.output).toContain("literal=true")
    expect(result.output).not.toContain("Use offset=")
    expect(result.output).not.toContain("long-line.txt#")
    expect(result.metadata.truncated).toBe(true)
  })

  it.live("image files set truncated to false", function* () {
    const dir = yield* tmpdirScoped()
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
      "base64",
    )
    yield* put(path.join(dir, "image.png"), png)

    const result = yield* exec(dir, { filePath: path.join(dir, "image.png") })
    expect(result.metadata.truncated).toBe(false)
    expect((yield* fail(dir, { filePath: path.join(dir, "image.png") }, program)).message).toContain("direct read")
    expect(result.attachments?.length).toBe(1)
    expect(result.attachments?.[0]).not.toHaveProperty("id")
    expect(result.attachments?.[0]).not.toHaveProperty("sessionID")
    expect(result.attachments?.[0]).not.toHaveProperty("messageID")
  })

  it.live("detects attachment media from file contents", function* () {
    const dir = yield* tmpdirScoped()
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01])
    yield* put(path.join(dir, "image.bin"), jpeg)

    const result = yield* exec(dir, { filePath: path.join(dir, "image.bin") })
    expect(result.output).toBe("Image read successfully")
    expect(result.attachments?.[0].mime).toBe("image/jpeg")
    expect(result.attachments?.[0].url.startsWith("data:image/jpeg;base64,")).toBe(true)
  })

  it.live("large image files are properly attached without error", function* () {
    const result = yield* exec(FIXTURES_DIR, { filePath: path.join(FIXTURES_DIR, "large-image.png") })
    expect(result.metadata.truncated).toBe(false)
    expect(result.attachments?.length).toBe(1)
    expect(result.attachments?.[0].type).toBe("file")
    expect(result.attachments?.[0]).not.toHaveProperty("id")
    expect(result.attachments?.[0]).not.toHaveProperty("sessionID")
    expect(result.attachments?.[0]).not.toHaveProperty("messageID")
  })

  // 260904 cc 附件分支的两道上限。图片走 processor.ts 的 Image.normalize（5MB base64 + 自动降质），
  // 这里那道 32MB 只是内存闸门；PDF 在 processor 里被 startsWith("image/") 排除、原样透传，
  // 所以它的线必须画在 read 这里，与图片同一条 5MB base64 预算（反推磁盘 3.75MB）。
  it.live("oversized PDFs are not inlined; the file is left alone", function* () {
    const dir = yield* tmpdirScoped()
    // %PDF- magic + 填充到 4MB，超过 3.75MB 的磁盘线
    const pdf = Buffer.concat([Buffer.from("%PDF-1.7"), Buffer.alloc(4 * 1024 * 1024, 0x20)])
    const file = path.join(dir, "big.pdf")
    yield* put(file, pdf)

    const result = yield* exec(dir, { filePath: file })
    expect(result.attachments).toHaveLength(0)
    expect(result.output).toContain("PDF not attached")
    expect(result.output).toContain("cannot be downscaled")
    expect(result.metadata.truncated).toBe(true)
    // 文件没被动过
    expect(Buffer.byteLength(yield* load(file))).toBe(pdf.length)
  })

  it.live("reads actual PDF pages, not the original document, and rejects ambiguous ranges", function* () {
    const dir = yield* tmpdirScoped()
    const filePath = path.join(dir, "pages.pdf")
    const doc = yield* Effect.promise(() => PDFDocument.create())
    for (let i = 1; i <= 12; i++) doc.addPage([i * 100, 700])
    yield* put(filePath, yield* Effect.promise(() => doc.save()))
    for (const pages of [undefined, "3-12", "11"]) {
      const result = yield* exec(dir, { filePath, pages })
      const url = result.attachments?.[0]?.url ?? ""
      const selected = yield* Effect.promise(() => PDFDocument.load(Buffer.from(url.split(",")[1], "base64")))
      const expected = pages === "11" ? [11] : Array.from({ length: 10 }, (_, i) => i + (pages ? 3 : 1))
      expect(selected.getPages().map((p) => p.getWidth() / 100)).toEqual(expected)
      expect(result.attachments?.[0]?.metadata?.pdfPages).toBe(expected.length)
      expect(result.output).toContain("of 12")
    }
    for (const pages of ["1-11", "0", "2-1", "1-", "1,2", "13"]) {
      expect((yield* fail(dir, { filePath, pages })).message).toContain("pages")
    }
    expect((yield* fail(dir, { filePath, pages: "2", offset: 1 })).message).toContain("offset")
    // A large source can still produce a small, valid page attachment.
    yield* put(filePath, Buffer.concat([yield* Effect.promise(() => doc.save()), Buffer.alloc(4 * 1024 * 1024, 32)]))
    const selected = yield* exec(dir, { filePath, pages: "12" })
    expect(selected.output).toContain("PDF pages 12-12 of 12")
    expect(selected.attachments?.[0]?.url.length).toBeLessThan(5 * 1024 * 1024)
  })

  it.live("PDFs under the budget are still inlined", function* () {
    const dir = yield* tmpdirScoped()
    const pdf = Buffer.concat([Buffer.from("%PDF-1.7"), Buffer.alloc(1024, 0x20)])
    const file = path.join(dir, "small.pdf")
    yield* put(file, pdf)

    const result = yield* exec(dir, { filePath: file })
    expect(result.output).toBe("PDF read successfully")
    expect(result.attachments?.[0].mime).toBe("application/pdf")
    expect((yield* fail(dir, { filePath: file, pages: "1" })).message).toContain("Cannot extract")
  })

  it.live("oversized images are not inlined either", function* () {
    const dir = yield* tmpdirScoped()
    // PNG magic + 填充到 33MB，超过 32MB 的内存闸门
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(33 * 1024 * 1024, 0x00),
    ])
    const file = path.join(dir, "huge.png")
    yield* put(file, png)

    const result = yield* exec(dir, { filePath: file })
    expect(result.attachments).toHaveLength(0)
    expect(result.output).toContain("Image not attached")
    expect(result.output).toContain("33.0 MB")
  })

  it.live(".fbs files (FlatBuffers schema) are read as text, not images", function* () {
    const dir = yield* tmpdirScoped()
    const fbs = `namespace MyGame;

table Monster {
  pos:Vec3;
  name:string;
  inventory:[ubyte];
}

root_type Monster;`
    yield* put(path.join(dir, "schema.fbs"), fbs)

    const result = yield* exec(dir, { filePath: path.join(dir, "schema.fbs") })
    expect(result.attachments).toHaveLength(0)
    expect(result.output).toContain("namespace MyGame")
    expect(result.output).toContain("table Monster")
  })

  it.live("falls through unsupported image mime types to text", function* () {
    const dir = yield* tmpdirScoped()
    const cases = [
      ["image.bmp", "BM text content"],
      ["photo.tiff", "II text content"],
      ["photo.avif", "avif text content"],
    ] as const

    for (const item of cases) {
      yield* put(path.join(dir, item[0]), item[1])
      const result = yield* exec(dir, { filePath: path.join(dir, item[0]) })
      expect(result.attachments).toHaveLength(0)
      expect(result.output).toContain(item[1])
    }
  })
})

describe("tool.read loaded instructions", () => {
  it.instance("a program page neither claims nearby rules nor unlocks a write past them", function* () {
    const dir = (yield* TestInstance).directory
    const filePath = path.join(dir, "src", "file.ts")
    const rules = path.join(dir, "src", "AGENTS.md")
    yield* put(rules, "Follow nearby rules.")
    yield* put(filePath, "source")
    const nested = yield* run({ filePath }, program)
    expect(nested.metadata.loaded).toEqual([])
    expect(nested.output).not.toContain("Follow nearby rules.")
    const pending = yield* (yield* Instruction.Service).beforeWrite(program, [filePath])
    expect(pending?.metadata.blocked).toBe(true)
    expect(pending?.output).toContain("Follow nearby rules.")
    expect((yield* run({ filePath }, { ...program, extra: {} })).metadata.loaded).toEqual([rules])
  })

  it.live("sends the nearby rules on a first media read, with the same evidence as text", function* () {
    const dir = yield* tmpdirScoped()
    const rules = path.join(dir, "art", "AGENTS.md")
    const file = path.join(dir, "art", "reference.pdf")
    yield* put(rules, "Match the reference scale.")
    yield* put(file, Buffer.from("%PDF-1.7 sample"))
    const result = yield* exec(dir, { filePath: file })
    expect(result.attachments?.[0].mime).toBe("application/pdf")
    expect(result.metadata.loaded).toEqual([rules])
    expect(result.output).toContain("Match the reference scale.")
  })

  it.live("a failed binary read cannot take instructions away from a later read", function* () {
    const dir = yield* tmpdirScoped()
    const rules = path.join(dir, "assets", "AGENTS.md")
    yield* put(rules, "Keep authored names.")
    const binary = path.join(dir, "assets", "bad.bin")
    yield* put(binary, Buffer.from([0, 0, 0, 0, 0, 0, 0]))
    const file = path.join(dir, "assets", "notes.txt")
    yield* put(file, "asset notes")
    yield* provideInstance(dir)(Effect.gen(function* () {
      expect(Exit.isFailure(yield* run({ filePath: binary }).pipe(Effect.exit))).toBe(true)
      const result = yield* run({ filePath: file })
      expect(result.output).toContain("Keep authored names.")
      expect(result.metadata.loaded).toEqual([rules])
    }))
  })

  it.live("loads AGENTS.md from parent directory and includes in metadata", function* () {
    const dir = yield* tmpdirScoped()
    yield* put(path.join(dir, "subdir", "AGENTS.md"), "# Test Instructions\nDo something special.")
    yield* put(path.join(dir, "subdir", "nested", "test.txt"), "test content")

    const result = yield* exec(dir, { filePath: path.join(dir, "subdir", "nested", "test.txt") })
    expect(result.output).toContain("test content")
    expect(result.output).toContain("system-reminder")
    expect(result.output).toContain("Test Instructions")
    expect(result.metadata.loaded).toContain(path.join(dir, "subdir", "AGENTS.md"))
  })
})

describe("tool.read binary detection", () => {
  it.live("rejects text extension files with null bytes", function* () {
    const dir = yield* tmpdirScoped()
    const bytes = Buffer.from([0x68, 0x65, 0x6c, 0x6c, 0x6f, 0x00, 0x77, 0x6f, 0x72, 0x6c, 0x64])
    yield* put(path.join(dir, "null-byte.txt"), bytes)

    const err = yield* fail(dir, { filePath: path.join(dir, "null-byte.txt") })
    expect(err.message).toContain("Cannot read binary file")
  })

  it.live("rejects known binary extensions", function* () {
    const dir = yield* tmpdirScoped()
    yield* put(path.join(dir, "module.wasm"), "not really wasm")

    expect((yield* fail(dir, { filePath: path.join(dir, "module.wasm") })).message).toContain("Cannot read binary file")
  })
})

// 260730 Karina 读取侧编码检测。这两条锁的是 read 与 edit 的一致性：read 产
// [path#TAG]、edit 用 Bom.decode 算 currentHash 校验陈旧度，两边必须按同一条规则
// 嗅同一段头部，否则非 UTF-8 文件会次次 hash mismatch。read 是流式的、拿不到全文，
// 所以规则定成"只嗅头部 SNIFF_BYTES 字节"，两边才对得上。
describe("tool.read 编码检测", () => {
  // GBK 编码的两行：「中文测试内容」「第二行：项目报表」
  const GBK = new Uint8Array([
    0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xe2, 0xca, 0xd4, 0xc4, 0xda, 0xc8, 0xdd, 0x0a, 0xb5, 0xda, 0xb6, 0xfe, 0xd0, 0xd0,
    0xa3, 0xba, 0xcf, 0xee, 0xc4, 0xbf, 0xb1, 0xa8, 0xb1, 0xed, 0x0a,
  ])

  it.instance("GBK 文本和全文指纹都使用 edit 侧同一解码", function* () {
    const filepath = path.join((yield* TestInstance).directory, "gbk.txt")
    yield* put(filepath, GBK)

    const result = yield* run({ filePath: filepath })

    // 261108 Red 期望文本从同一条检测链解出：SYSTEM_ENCODING 随 ICU locale 变
    // （dev 机 zh→gb18030，CI en-US→windows-1252），read 产出必须与它一致，不能硬编码中文
    for (const line of Bom.decode(GBK).text.split("\n").filter(Boolean)) {
      expect(result.output).toContain(line)
    }
    expect(result.output).not.toContain("�")
    expect(result.output).toContain(`#${Hash.fileTag(Bom.decode(GBK).text)}]`)
  })

  it.instance("UTF-8 文件的 tag 不受检测改动影响", function* () {
    const filepath = path.join((yield* TestInstance).directory, "utf8.txt")
    const content = "中文测试内容\n第二行：项目报表\n"
    yield* put(filepath, content)

    const result = yield* run({ filePath: filepath })

    expect(result.output).toContain("中文测试内容")
    expect(result.output).toContain(`#${Hash.fileTag(content)}]`)
  })
})

// 260827 cc 折叠重读：重复 read 同一文件时把未变区段折起来。
// 这两个是纯函数，单独测——不走 TestInstance fixture（该 fixture 有「每批第 2 条必超时」的既有毛病）。
describe("read.折叠重读", () => {
  const render = (lines: string[], filepath = "/tmp/a.ts") =>
    [
      `<path>${filepath}</path>`,
      `<type>file</type>`,
      `[${filepath}#abcd]`,
      "<content>\n" + lines.map((l, i) => `${i + 1}: ${l}`).join("\n"),
      "",
      `(End of file - total ${lines.length} lines)`,
      "</content>",
    ].join("\n")

  const body = (lines: string[]) => Array.from({ length: 30 }, (_, i) => lines[i] ?? `line ${i + 1}`)

  test("能从一份完整 read 输出里反解出原始内容", () => {
    const lines = body([])
    expect(recoverPriorLines(render(lines))).toEqual(lines)
  })

  test("拒绝反解被截断的输出", () => {
    const capped = render(body([])).replace(
      "(End of file - total 30 lines)",
      "(Output capped at 50 KB. Showing lines 1-30.)",
    )
    expect(recoverPriorLines(capped)).toBeUndefined()
  })

  test("拒绝把折叠过的输出当作下次的基准（行号不连续）", () => {
    const prev = body([])
    const cur = [...prev]
    cur[14] = "CHANGED"
    const folded = collapseUnchanged(prev, cur)!
    expect(folded).toBeDefined()
    // 拿折叠结果拼成一份输出，反解必须失败，否则会以错误的基准继续折
    const fake = render(body([])).replace(/(<content>\n)[\s\S]*?(\n\n\(End of file)/, `$1${folded}$2`)
    expect(recoverPriorLines(fake)).toBeUndefined()
  })

  test("折叠后保留绝对行号，改动行与其上下文都在", () => {
    const prev = body([])
    const cur = [...prev]
    cur[14] = "CHANGED HERE"
    const folded = collapseUnchanged(prev, cur)!
    expect(folded).toContain("15: CHANGED HERE")
    expect(folded).toContain("12: line 12") // 上文锚点
    expect(folded).toContain("18: line 18") // 下文锚点
    expect(folded).toContain("unchanged since your last read")
    // 被折掉的行不该出现
    expect(folded).not.toContain("5: line 5")
  })

  test("省不下多少就不折，退回发全文", () => {
    const prev = body([])
    const cur = prev.map((l, i) => (i % 2 === 0 ? "CHANGED " + i : l))
    expect(collapseUnchanged(prev, cur)).toBeUndefined()
  })

  test("文件没变时整份折起来", () => {
    const lines = body([])
    expect(collapseUnchanged(lines, lines)!).toContain("lines 1-30 unchanged")
  })
})

function history(...results: Tool.ExecuteResult[]): Tool.Context["messages"] {
  return results.map((result) => {
    const id = MessageID.ascending()
    return {
      info: {
        id, sessionID: ctx.sessionID, role: "assistant", agent: "build",
        mode: "build", parentID: ctx.messageID, time: { created: 0, completed: 1 }, modelID: ModelID.make("test"),
        providerID: ProviderID.make("test"), path: { cwd: ".", root: "." }, cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      },
      parts: [
        {
          type: "tool", tool: "read", callID: id, id: PartID.ascending(),
          sessionID: ctx.sessionID, messageID: id,
          state: {
            status: "completed", title: result.title, output: result.output, input: {},
            metadata: result.metadata, time: { start: 0, end: 1 },
          },
        },
      ],
    }
  })
}

const editing = testEffect(Layer.mergeAll(
  readLayer(), Ripgrep.defaultLayer, Bus.layer, LSP.defaultLayer, Format.defaultLayer, RuntimeFlags.defaultLayer,
))

function after(tool: string, result: Tool.ExecuteResult) {
  const messages = history(result)
  const part = messages[0].parts[0]
  if (part.type !== "tool" || part.state.status !== "completed") throw new Error("Expected a completed tool")
  part.tool = tool
  return { ...ctx, messages, receipt: part.state }
}

editing.instance("code_symbol carries current package rules before a patch, without granting a file read", function* () {
  const dir = (yield* TestInstance).directory
  const file = path.join(dir, "pkg", "entry.ts")
  const rules = path.join(dir, "pkg", "AGENTS.md")
  yield* put(rules, "Return 402.")
  yield* put(file, "export function bill() { return 401 }\n")
  const symbol = yield* (yield* CodeSymbolTool).init()
  const patch = yield* (yield* ApplyPatchTool).init()
  const args = { input: "*** Begin Patch\n*** Update File: pkg/entry.ts\n@@\n-export function bill() { return 401 }\n+export function bill() { return 402 }\n*** End Patch" }
  const lookup = yield* symbol.execute({ name: "bill", file }, ctx)
  expect(lookup.output).toContain("Return 402.")
  expect(Exit.isFailure(yield* Effect.exit(FileTime.assert(ctx.sessionID, file)))).toBe(true)
  const prior = after("code_symbol", lookup)
  // A concurrent lookup or a compacted or truncated result cannot unlock a write.
  const service = yield* Instruction.Service
  expect(yield* service.beforeWrite(ctx, [file])).toBeDefined()
  prior.receipt.time.compacted = 1
  expect(yield* service.beforeWrite(prior, [file])).toBeDefined()
  delete prior.receipt.time.compacted
  prior.receipt.output = lookup.output.slice(0, -20)
  expect(yield* service.beforeWrite(prior, [file])).toBeDefined()
  prior.receipt.output = lookup.output
  expect((yield* patch.execute(args, prior)).output).toContain("Success")
  yield* put(rules, "Return 403.")
  expect((yield* service.beforeWrite(prior, [file]))?.output).toContain("Return 403.")
  const read = yield* run({ filePath: rules })
  expect(yield* service.beforeWrite(after("read", read), [file])).toBeUndefined()
})

editing.instance("one preflight covers both ends of a move and defers the entire patch", function* () {
  const dir = (yield* TestInstance).directory
  const source = path.join(dir, "a", "entry.txt")
  const dest = path.join(dir, "b", "sub", "new.txt")
  const extra = path.join(dir, "b", "other.txt")
  yield* put(path.join(dir, "a", "AGENTS.md"), "Old scope")
  yield* put(path.join(dir, "b", "AGENTS.md"), "New scope")
  yield* put(source, "old\n")
  const patch = yield* (yield* ApplyPatchTool).init()
  const args = { input: "*** Begin Patch\n*** Add File: b/other.txt\n+extra\n*** Update File: a/entry.txt\n*** Move to: b/sub/new.txt\n@@\n-old\n+new\n*** End Patch" }
  const ask = asks()
  const first = yield* patch.execute(args, ask.next)
  expect(first.metadata.blocked).toBe(true)
  expect(first.output).toContain("Old scope")
  expect(first.output.match(/New scope/g)).toHaveLength(1)
  expect(ask.items.some((item) => item.permission === "edit")).toBe(false)
  expect(yield* Effect.promise(() => Bun.file(source).text())).toBe("old\n")
  expect(yield* Effect.promise(() => Bun.file(extra).exists())).toBe(false)
  expect((yield* patch.execute(args, after("apply_patch", first))).output).toContain("Success")
  expect(yield* Effect.promise(() => Bun.file(dest).text())).toBe("new\n")
  expect(yield* Effect.promise(() => Bun.file(extra).text())).toBe("extra\n")
})

editing.instance("write and edit wait for a visible rule, then accept the same read receipt", function* () {
  const dir = (yield* TestInstance).directory
  const filePath = path.join(dir, "src", "new.txt")
  yield* put(path.join(dir, "src", "AGENTS.md"), "Use short names.")
  const write = yield* (yield* WriteTool).init()
  const edit = yield* (yield* EditTool).init()
  const args = { filePath, content: "first" }
  const change = { filePath, oldString: "first", newString: "second" }
  const first = yield* write.execute(args, ctx)
  expect(first.metadata.blocked).toBe(true)
  expect(yield* Effect.promise(() => Bun.file(filePath).exists())).toBe(false)
  yield* write.execute(args, after("write", first))
  const read = yield* run({ filePath })
  expect((yield* edit.execute(change, ctx)).metadata.blocked).toBe(true)
  yield* edit.execute(change, after("read", read))
  expect(yield* Effect.promise(() => Bun.file(filePath).text())).toBe("second")
})

editing.instance("a write waits for all visible pages of an oversized directory rule", function* () {
  const dir = path.join((yield* TestInstance).directory, "pkg")
  const filePath = path.join(dir, "new.txt")
  const rules = path.join(dir, "AGENTS.md")
  const body = "Keep the license.\n" + "a".repeat(33_000) + "\n" + "b".repeat(20_000)
  yield* put(rules, body)
  const write = yield* (yield* WriteTool).init()
  const args = { filePath, content: "ok" }
  const first = yield* write.execute(args, ctx)
  expect(first.metadata.loaded).toEqual([])
  expect(first.output).toContain("max_resolved_bytes")
  expect(first.output).toContain(JSON.stringify(rules))
  const head = yield* run({ filePath: rules, expand: true })
  expect((yield* write.execute(args, after("read", head))).output).toContain("offset=3")
  expect(yield* Effect.promise(() => Bun.file(filePath).exists())).toBe(false)
  const tail = yield* run({ filePath: rules, offset: 3, expand: true })
  const prior = { ...ctx, messages: history(head, tail) }
  yield* write.execute(args, prior)
  expect(yield* Effect.promise(() => Bun.file(filePath).text())).toBe("ok")
  yield* put(rules, body.replace("Keep", "Change"))
  expect((yield* write.execute(args, prior)).output).toContain("offset=1")
})

const rows = Array.from({ length: 100 }, (_, i) => `第 ${i + 1} 行 contains unique data for the test case`)

const replay = Effect.fnUntraced(function* (messages: Tool.Context["messages"], base = ctx, toolOutputMaxChars?: number) {
  const request = yield* MessageV2.toModelMessagesEffect(messages, testModel(), { toolOutputMaxChars })
  return { ...base, messages, hasToolOutput: MessageV2.toolOutputMatcher(request) }
})

it.instance("folds overlapping visible pages by absolute line and still allows an exact reread", function* () {
  const filePath = path.join((yield* TestInstance).directory, "pages.txt")
  yield* put(filePath, rows.join("\n"))
  const a = yield* run({ filePath, offset: 11, limit: 20 })
  const b = yield* run({ filePath, offset: 31, limit: 20 })
  const ask = asks()
  const next = yield* replay(history(a, b), ask.next)
  const params = { filePath, offset: 21, limit: 40 }
  const slice = yield* run(params, next)
  expect(slice.output).toContain("lines 21-47 unchanged")
  expect(slice.output).toContain("48: 第 48 行")
  expect(slice.output).toContain("60: 第 60 行")
  expect(slice.output).toContain("Use offset=61")
  expect(slice.output).toContain("expand=true")
  expect(slice.metadata.readPath).toBe(a.metadata.readPath)
  expect(ask.items.some((req) => req.permission === "read")).toBe(true)
  const expanded = yield* run({ ...params, expand: true }, next)
  expect(expanded.output).toContain("21: 第 21 行")
  expect(expanded.output).not.toContain("unchanged")
  expect((yield* run(params, { ...next, extra: { programmaticRead: true } })).output).toBe(expanded.output)
  expect(Buffer.byteLength(slice.output)).toBeLessThan(Buffer.byteLength(expanded.output) * 0.7)
  const end = yield* run({ filePath, offset: 61 })
  const again = yield* run({ filePath, offset: 61 }, yield* replay(history(end)))
  expect(again.output).toContain("lines 61-100 unchanged")
  expect(again.output).toContain("End of file - total 100 lines")
})

it.instance("does not fold a revised page, another session, or invisible and partial evidence", function* () {
  const filePath = path.join((yield* TestInstance).directory, "snapshot.txt")
  yield* put(filePath, rows.join("\n"))
  const params = { filePath, offset: 24, limit: 40 }
  const first = yield* run(params)
  const messages = history(first)
  const prior = yield* replay(messages)
  const other = yield* run(params, { ...prior, sessionID: SessionID.make("ses_different") })
  expect(other.output).toContain("24: 第 24 行")
  const info = messages[0].info
  if (info.role !== "assistant") throw new Error("expected an assistant turn")
  info.error = { name: "UnknownError", data: { message: "stream failed after read" } }
  expect((yield* run(params, yield* replay(messages))).output).toBe(first.output)
  delete info.error
  expect((yield* run(params, yield* replay(messages, ctx, 200))).output).toBe(first.output)
  const part = messages[0].parts[0]
  if (part.type !== "tool" || part.state.status !== "completed") throw new Error("expected a completed read")
  part.state.time.compacted = 10
  expect((yield* run(params, prior)).output).toContain("24: 第 24 行")
  const clipped = history({ ...first, output: first.output.replace("40: 第", "41: 第") })
  expect((yield* run(params, yield* replay(clipped))).output).toContain("24: 第 24 行")
  const edited = [...rows]
  edited[30] = "changed"
  yield* put(filePath, edited.join("\n"))
  const next = yield* run(params, yield* replay(history(first)))
  expect(next.output).toContain("31: changed")
  expect(next.output).toContain("24: 第 24 行")
  expect(next.output).toContain(`#${Hash.fileTag(edited.join("\n"))}]`)
  const full = yield* run({ filePath })
  yield* put(filePath, rows.join("\n"))
  const restored = yield* run({ filePath }, yield* replay(history(full)))
  expect(restored.output).toContain("lines 1-27 unchanged")
  expect(restored.output).toContain("31: 第 31 行")
})

test("mobile source excerpts reject past EOF and paginate on intact lines without splitting Unicode", async () => {
  await using dir = await tmpdir()
  const file = path.join(dir.path, "sample.ts")
  const read = async (offset = 1) => readMobileSnippet((await prepareMobileRead(dir.path, file, offset))!)
  await writeFile(file, "one\ntwo\n")
  expect(await read(2)).toEqual({ content: "2: two", next: undefined, truncated: false })
  await expect(read(3)).rejects.toThrow("out of range")
  await writeFile(file, "a".repeat(1_999) + "🌟tail")
  const line = await read()
  expect(line.content.isWellFormed()).toBe(true)
  expect(line.content).toContain("[line truncated]")
  expect(line.truncated).toBe(true)
  await writeFile(file, Array.from({ length: 21 }, () => "b".repeat(1_900)).join("\n"))
  const page = await read()
  expect(page.content.length).toBeLessThanOrEqual(32_000)
  expect(page.content.split("\n")).toHaveLength(16)
  expect(page.next).toBe(17)
  expect(page.truncated).toBe(true)
  const tail = await read(page.next)
  expect(tail.content.startsWith("17: ")).toBe(true)
  expect(tail.truncated).toBe(false)
})

it.instance("built-in read supplies trusted evidence and executes only the approved excerpt", function* () {
  const { directory } = yield* InstanceState.context
  const file = path.join(directory, "bounded-read.ts")
  yield* Effect.promise(() => writeFile(file, "export const first = 1\nexport const second = 2\n"))
  const result = yield* run(
    { filePath: file, offset: 2, limit: 1 },
    {
      ...ctx,
      ask: (request) =>
        Effect.gen(function* () {
          expect(request.permission).toBe("read")
          const proof = mobileRead(request)
          expect(proof?.file).toBe(file)
          expect(proof?.offset).toBe(2)
          proof!.approved = yield* Effect.promise(() =>
            prepareMobileRead(proof!.directory, proof!.file, proof!.offset, proof!.limit),
          )
        }),
    },
  )
  expect(result.output).toContain("2: export const second = 2")
  expect(result.output).toContain("regular read on the desktop")
  expect(result.metadata.truncated).toBe(false)
  expect(result.metadata.readPath).toBeUndefined()
  expect(result.output).not.toContain("first")
  expect(result.attachments ?? []).toHaveLength(0)
  const proof = yield* Effect.promise(() => prepareMobileRead(directory, file, 1, 1))
  expect(proof).toBeDefined()
  yield* Effect.promise(() => writeFile(file, "export const edited = 3\n"))
  const blocked = yield* Effect.tryPromise(() => readMobileSnippet(proof!)).pipe(Effect.exit)
  expect(Exit.isFailure(blocked)).toBe(true)
}, { git: true })

testEffect(Layer.mergeAll(readLayer(), Ripgrep.defaultLayer)).instance(
  "read folds visible RCI source only after a fresh authorized read, keeping edit tags and changed text",
  () =>
    Effect.gen(function* () {
      const filePath = path.join((yield* TestInstance).directory, "body.ts")
      const raw = ["function work() {", ...rows.map((s) => "  // " + s), "}"].join("\r\n")
      yield* put(filePath, raw)
      const symbol = yield* (yield* CodeSymbolTool).init()
      const region = yield* symbol.execute({ name: "work", lines: 38 }, ctx)
      expect(Exit.isFailure(yield* Effect.exit(FileTime.assert(ctx.sessionID, filePath)))).toBe(true)
      const messages = history(region)
      const part = messages[0].parts[0]
      if (part.type !== "tool" || part.state.status !== "completed") throw new Error("Expected source")
      part.tool = "code_symbol"
      const ask = asks()
      const next = yield* replay(messages, ask.next)
      const params = { filePath, limit: 50 }
      const folded = yield* run(params, next)
      yield* FileTime.assert(ctx.sessionID, filePath)
      expect(folded.output).toContain("lines 1-35 unchanged")
      expect(folded.output).toContain("39:   // 第 38 行")
      expect(folded.output).toContain(`[${filePath}#${Hash.fileTag(raw)}]`)
      expect(ask.items.some((item) => item.permission === "read")).toBe(true)
      const full = yield* run({ ...params, expand: true }, next)
      expect(full.output).toContain("2:   // 第 1 行")
      expect((yield* run(params, { ...next, extra: { programmaticRead: true } })).output).toBe(full.output)
      part.state.time.compacted = 1
      expect((yield* run(params, next)).output).toBe(full.output)
      delete part.state.time.compacted
      part.state.output = region.output.slice(0, -5)
      expect((yield* run(params, next)).output).toBe(full.output)
      part.state.output = region.output
      yield* put(filePath, raw.replace("第 3 行", "changed"))
      const updated = yield* run(params, next)
      expect(updated.output).toContain("4:   // changed")
      expect(updated.output).not.toContain("unchanged")
    }),
)

testEffect(Layer.mergeAll(readLayer(), Ripgrep.defaultLayer)).instance(
  "implicit symbol bodies reuse only visible, current-turn source and preserve every missing line",
  () =>
    Effect.gen(function* () {
      const filePath = path.join((yield* TestInstance).directory, "visible.ts")
      const raw = ["function work() {", ...rows.slice(0, 40).map((s) => "  // " + s), "}"].join("\n")
      yield* put(filePath, raw)
      const symbol = yield* (yield* CodeSymbolTool).init()
      const args = { file: "visible.ts", name: "work" }
      const messages = history(yield* symbol.execute(args, ctx))
      const part = messages[0].parts[0]
      if (part.type !== "tool" || part.state.status !== "completed") throw new Error("Expected source")
      part.tool = "code_symbol"
      const next = yield* replay(messages)
      const again = yield* symbol.execute(args, next)
      expect(again.output).toContain("lines 1-42 unchanged")
      expect(again.output).toContain("expand=true")
      expect(again.metadata).not.toHaveProperty("sourceFile")
      expect(again.metadata).toMatchObject({ symbolFile: args.file })
      expect(Exit.isFailure(yield* Effect.exit(FileTime.assert(ctx.sessionID, filePath)))).toBe(true)
      expect((yield* symbol.execute({ ...args, lines: 42 }, next)).output).toContain(raw)
      expect((yield* symbol.execute(args, { ...next, extra: { programmaticRead: true } })).output).toContain(raw)
      expect((yield* symbol.execute(args, { ...next, sessionID: SessionID.make("ses_new") })).output).toContain(raw)
      part.state.time.compacted = 5
      expect((yield* symbol.execute(args, next)).output).toContain(raw)
      delete part.state.time.compacted
      const page = yield* run({ filePath, limit: 31 })
      const visible = yield* replay(history(page))
      const rest = yield* symbol.execute(args, visible)
      expect(rest.output).toContain("lines 1-28 unchanged")
      for (const [i, line] of raw.split("\n").entries()) {
        if (i >= 28) expect(rest.output).toContain(String(i + 1) + ": " + line)
      }
      visible.messages.push({
        info: {
          role: "user", id: MessageID.ascending(), sessionID: ctx.sessionID, agent: "build",
          time: { created: 2 },
          model: { modelID: ModelID.make("test"), providerID: ProviderID.make("test") },
        },
        parts: [],
      })
      expect((yield* symbol.execute(args, visible)).output).toContain(raw)
      const revised = raw.replace("第 3 行", "updated")
      yield* put(filePath, revised)
      expect((yield* symbol.execute(args, next)).output).toContain(revised)
    }),
)
