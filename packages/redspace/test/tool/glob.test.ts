import { describe, expect } from "bun:test"
import path from "path"
import { symlink } from "node:fs/promises"
import { Cause, Effect, Exit, Stream } from "effect"
import { GlobTool } from "../../src/tool/glob"
import { Ripgrep } from "../../src/file/ripgrep"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { Global } from "@redcode-ai/core/global"
import { TestInstance, tmpdirScoped } from "../fixture/fixture"
import { git, githubBase } from "../fixture/git-reference"
import { testEffect } from "../lib/effect"
import { Permission } from "../../src/permission"
import type * as Tool from "../../src/tool/tool"
import { toolContext } from "../fixture/tool-context"
import { referenceSearchLayer } from "../fixture/search"

const it = testEffect(referenceSearchLayer())
const scout = testEffect(referenceSearchLayer({ experimentalReference: true }))

const ctx = toolContext({ callID: "" })
const program = toolContext({ extra: { programmatic: true, programFormat: "json" } })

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
    } satisfies Tool.Context,
  }
}

describe("tool.glob", () => {
  it.instance("limits both fuzzy and exact results without claiming completeness", function* () {
    const glob = yield* (yield* GlobTool).init()
    for (const fuzzy of [true, false]) {
      const found = yield* glob.execute({ pattern: fuzzy ? "acctsvc" : "*.ts", fuzzy, maxResults: 1 }, ctx)
      expect(found.metadata).toMatchObject({ count: 1, truncated: true })
      expect(found.output.match(/\.ts$/gm)).toHaveLength(1)
      expect(found.output).toContain("1 match")
    }
  }, { files: { "AccountService.ts": "", "AccountService2.ts": "" } })

  it.instance("distinguishes display limits, candidate limits and partial enumeration", function* () {
    const rg = yield* Ripgrep.Service
    for (const n of [1, 2, 101]) {
      const glob = yield* GlobTool.pipe(Effect.provideService(Ripgrep.Service, {
        ...rg,
        files: ({ onPartial }) => {
          if (n === 1) onPartial?.("restricted: permission denied")
          return Stream.fromIterable(Array<string>(n).fill("a.ts"))
        },
      }))
      const result = yield* (yield* glob.init()).execute({ pattern: "*.ts", maxResults: 1 }, ctx)
      expect(result.output.includes("first 100")).toBe(n > 100)
      expect(result.output.includes("Incomplete search")).toBe(n === 1)
      expect(result.output.includes("restricted: permission denied")).toBe(n === 1)
      expect(result.metadata).toMatchObject({ count: 1, truncated: true })
      const json = yield* (yield* glob.init()).execute({ pattern: "*.ts", maxResults: 1 }, program)
      const page = JSON.parse(json.output)
      expect(page).toMatchObject({ partial: n === 1, scanLimited: n > 100, truncated: true })
      expect(page.files).toHaveLength(1)
      expect(page.files[0].path).toEndWith("a.ts")
    }
  }, { files: { "a.ts": "" } })

  it.instance("keeps complete inventory rows and valid indexes under the JSON budget", function* () {
    const rg = yield* Ripgrep.Service
    const prefix = ("folder".repeat(25) + "/").repeat(4)
    const info = yield* GlobTool.pipe(Effect.provideService(Ripgrep.Service, {
      ...rg,
      files: () => Stream.fromIterable(Array.from({ length: 100 }, (_, i) => `${prefix}${i}/a.ts`)),
    }))
    const result = yield* (yield* info.init()).execute({ pattern: "*.ts", inventory: true }, program)
    const page = JSON.parse(result.output)
    expect(page.truncated).toBe(true)
    expect(page.files.length).toBeGreaterThan(0)
    expect(page.files.length).toBeLessThan(100)
    expect(page.candidateIndexes.sameName[0]).toEqual([...page.files.keys()])
    expect(page.warning).toContain("budget")
    expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(50 * 1024)
  })

  it.instance("keeps enumeration diagnostics in fuzzy and inventory results", function* () {
    const rg = yield* Ripgrep.Service
    const tool = yield* GlobTool.pipe(Effect.provideService(Ripgrep.Service, {
      ...rg,
      files: ({ onPartial }) => {
        onPartial?.("restricted: permission denied")
        return Stream.make("a.ts")
      },
    }))
    const glob = yield* tool.init()
    const fuzzy = yield* glob.execute({ pattern: "other", fuzzy: true }, ctx)
    expect(fuzzy.output).toContain("restricted: permission denied")
    expect(fuzzy.output).not.toContain("No files found")
    const inventory = yield* glob.execute({ pattern: "*.ts", inventory: true }, ctx)
    expect(JSON.parse(inventory.output).warning).toContain("restricted: permission denied")
    const empty = JSON.parse((yield* glob.execute({ pattern: "other", fuzzy: true }, program)).output)
    expect(empty).toMatchObject({ files: [], truncated: true, partial: true })
    expect(empty.warning).toContain("restricted: permission denied")
    const page = JSON.parse((yield* glob.execute({ pattern: "*.ts", inventory: true }, program)).output)
    expect(page).toMatchObject({ files: [{ bytes: 0 }], partial: true, visibleBytes: 0, candidateIndexes: { sameName: [] } })
  }, { files: { "a.ts": "" } })

  it.instance("matches files from a directory path", function* () {
    const test = yield* TestInstance
    yield* Effect.promise(() => Bun.write(path.join(test.directory, "a.ts"), "export const a = 1\n"))
    yield* Effect.promise(() => Bun.write(path.join(test.directory, "b.txt"), "hello\n"))
    const glob = yield* (yield* GlobTool).init()
    const result = yield* glob.execute({ pattern: "*.ts", path: test.directory, fuzzy: false }, ctx)
    expect(result.metadata.count).toBe(1)
    expect(result.output).toContain(path.join(test.directory, "a.ts"))
    expect(result.output).not.toContain(path.join(test.directory, "b.txt"))
  })

  it.instance("keeps native order only for live files and fills gaps after edits to the workspace", function* () {
    const { directory } = yield* TestInstance
    const fs = yield* AppFileSystem.Service
    const from = (file: string) => path.join(directory, file)
    const write = (file: string, content = "") => fs.writeWithDirs(from(file), content)
    yield* write("src/AccountService.ts")
    yield* write("test/AccountService.ts")
    yield* write("private/AccountService.ts")
    yield* write(".gitignore", "private/\n")

    const rg = yield* Ripgrep.Service
    const { items, next } = asks()
    let ready = true
    const info = yield* GlobTool.pipe(
      Effect.provideService(Ripgrep.Service, {
        ...rg,
        fuzzy: (input) =>
          Effect.sync(() => {
            expect(items[0]).toMatchObject({ permission: "glob", patterns: ["acctsvc", "*"] })
            expect(input).toEqual({ cwd: directory, query: "acctsvc", signal: next.abort })
            if (!ready) return
            return [
              "private/AccountService.ts",
              "test/AccountService.ts",
              from("src/AccountService.ts"),
              "../src/AccountService.ts",
              path.join("src", "AccountService.ts"),
              "test/AccountService.ts",
              "missing/AccountService.ts",
            ]
          }),
      }),
    )
    const glob = yield* info.init()
    const input = { pattern: "acctsvc", fuzzy: true }
    const first = yield* glob.execute(input, next)
    expect(first.output.split("\n")).toEqual([from("test/AccountService.ts"), from("src/AccountService.ts")])

    yield* fs.remove(from("test/AccountService.ts"))
    yield* write(".gitignore", "private/\nsrc/\n")
    yield* write("new/AccountService.ts")
    const updated = yield* glob.execute(input, next)
    expect(updated.output).toBe(from("new/AccountService.ts"))
    expect(updated.metadata).toEqual({ count: 1, truncated: false })

    ready = false
    expect((yield* glob.execute(input, next)).output).toBe(updated.output)
    yield* fs.remove(from("new/AccountService.ts"))
    const missing = yield* glob.execute(input, next)
    expect(missing.output).toContain("No files found")
    expect(missing.metadata).toEqual({ count: 0, truncated: false })
  }, { git: true })

  it.instance("keeps fuzzy scans scoped and checks external directory permissions through aliases", function* () {
    const { directory } = yield* TestInstance
    const outside = yield* tmpdirScoped()
    const fs = yield* AppFileSystem.Service
    const alias = path.join(directory, "alias")
    const scoped = path.join(directory, "src", "AccountService.ts")
    yield* fs.writeWithDirs(scoped, "")
    yield* fs.writeWithDirs(path.join(directory, "AccountService.ts"), "")
    yield* fs.writeWithDirs(path.join(outside, "AccountService.ts"), "")
    yield* Effect.promise(() => symlink(outside, alias, process.platform === "win32" ? "junction" : "dir"))

    const rg = yield* Ripgrep.Service
    const info = yield* GlobTool.pipe(
      Effect.provideService(Ripgrep.Service, {
        ...rg,
        fuzzy: () => Effect.die(new Error("The index must only be queried at the workspace root")),
      }),
    )
    const glob = yield* info.init()
    const query = { pattern: "acctsvc", fuzzy: true }
    expect((yield* glob.execute({ ...query, path: "src" }, ctx)).output).toBe(scoped)

    const { items, next } = asks()
    const denied = yield* glob
      .execute(
        { ...query, path: "alias" },
        {
          ...ctx,
          ask: (request) =>
            request.permission === "external_directory"
              ? Effect.die(new Error("External directory denied"))
              : Effect.void,
        },
      )
      .pipe(Effect.exit)
    expect(Exit.isFailure(denied) && Cause.pretty(denied.cause)).toContain("External directory denied")

    const allowed = yield* glob.execute({ ...query, path: "alias" }, next)
    expect(items.map((item) => item.permission)).toEqual(["glob", "external_directory"])
    expect(items[1]?.metadata.filepath).toBe(AppFileSystem.normalizePath(outside))
    expect(allowed.output).toBe(path.join(alias, "AccountService.ts"))
  })

  it.instance("bounds fuzzy output by UTF-8 bytes and reports omitted paths", function* () {
    const { directory } = yield* TestInstance
    const scoped = path.join(directory, "src")
    const fs = yield* AppFileSystem.Service
    yield* Effect.forEach(
      Array.from({ length: 100 }, (_, i) => path.join(scoped, `acctsvc-${i}-${"文".repeat(60)}.ts`)),
      (file) => fs.writeWithDirs(file, ""),
      { concurrency: 8, discard: true },
    )
    const glob = yield* (yield* GlobTool).init()
    const result = yield* glob.execute({ pattern: "acctsvc", fuzzy: true, path: scoped }, ctx)
    expect(result.metadata.count).toBeGreaterThan(0)
    expect(result.metadata.count).toBeLessThan(100)
    expect(result.metadata.truncated).toBe(true)
    expect(result.output).toContain("Fuzzy results are incomplete")
    expect(Buffer.byteLength(result.output.split("\n\n")[0] ?? "")).toBeLessThanOrEqual(16 * 1024)
  })

  it.instance("rejects exact file paths", function* () {
    const file = path.join((yield* TestInstance).directory, "a.ts")
    yield* Effect.promise(() => Bun.write(file, "export const a = 1\n"))
    const glob = yield* (yield* GlobTool).init()
    const exit = yield* glob
      .execute(
        { pattern: "*.ts", path: file },
        ctx,
      )
      .pipe(Effect.exit)
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      const err = Cause.squash(exit.cause)
      expect(err instanceof Error ? err.message : String(err)).toContain("glob path must be a directory")
    }
  })

  scout.instance("does not ask for external_directory permission inside configured git references", function* () {
    yield* TestInstance
    const fs = yield* AppFileSystem.Service
    const cache = path.join(Global.Path.repos, "github.com", "redcode-glob-reference", "repo")
    yield* fs.remove(cache, { recursive: true }).pipe(Effect.ignore)
    yield* Effect.addFinalizer(() => fs.remove(cache, { recursive: true }).pipe(Effect.ignore))

    const source = yield* tmpdirScoped({ git: true })
    const remoteRoot = yield* tmpdirScoped()
    const remoteDir = path.join(remoteRoot, "redcode-glob-reference")
    const remoteRepo = path.join(remoteDir, "repo.git")
    yield* fs.writeWithDirs(path.join(source, "src", "index.ts"), "export const value = 1\n")
    yield* git(source, ["add", "."])
    yield* git(source, ["commit", "-m", "add source"])
    yield* fs.makeDirectory(remoteDir, { recursive: true }).pipe(Effect.orDie)
    yield* git(remoteRoot, ["clone", "--bare", source, remoteRepo])

    const { items, next } = asks()
    const glob = yield* (yield* GlobTool).init()
    const result = yield* githubBase(
      `file://${remoteRoot}/`,
      glob.execute({ pattern: "*.ts", path: path.join(cache, "src") }, next),
    )

    expect(result.metadata.count).toBe(1)
    expect(result.output).toContain(path.join(cache, "src", "index.ts"))
    expect(items.find((item) => item.permission === "external_directory")).toBeUndefined()
  }, { config: { reference: { docs: "redcode-glob-reference/repo" } } })
})
