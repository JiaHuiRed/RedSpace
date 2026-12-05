// 261205 Red V2 目录名投影：只读根 package.json 的显示名，不写库、不启动实例、不跑 git。
import { describe, expect, test } from "bun:test"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { NodePath } from "@effect/platform-node"
import { Effect, Layer, Path } from "effect"
import { symlink } from "fs/promises"
import path from "path"
import { enrichManifestName, readManifestName, type Info } from "@/project/project"
import { ProjectID } from "@/project/schema"
import { tmpdir } from "../fixture/fixture"

const layer = Layer.mergeAll(AppFileSystem.defaultLayer, NodePath.layer)
const run = <A, E>(effect: Effect.Effect<A, E, AppFileSystem.Service | Path.Path>) =>
  Effect.runPromise(effect.pipe(Effect.provide(layer)))

const info = (worktree: string, input: Partial<Info> = {}): Info => ({
  id: ProjectID.make("proj_manifest_test"),
  worktree,
  vcs: "git",
  time: { created: 1, updated: 1 },
  sandboxes: [],
  ...input,
})

const writeManifest = (directory: string, value: unknown) =>
  Bun.write(path.join(directory, "package.json"), JSON.stringify(value))

describe("readManifestName", () => {
  test("prefers productName, then displayName, then name without inventing capitalization", async () => {
    await using tmp = await tmpdir()
    await writeManifest(tmp.path, { name: "acme", productName: "Acme Workspace" })
    expect(await run(readManifestName(tmp.path))).toBe("Acme Workspace")

    await writeManifest(tmp.path, { name: "Acme Workspace", displayName: "Acme Display" })
    expect(await run(readManifestName(tmp.path))).toBe("Acme Display")

    await writeManifest(tmp.path, { productName: " ", name: "Acme Workspace" })
    expect(await run(readManifestName(tmp.path))).toBe("Acme Workspace")
  })

  test("returns undefined for a missing, empty, malformed, or oversized package.json", async () => {
    await using tmp = await tmpdir()
    expect(await run(readManifestName(tmp.path))).toBeUndefined()

    await Bun.write(path.join(tmp.path, "package.json"), "")
    expect(await run(readManifestName(tmp.path))).toBeUndefined()

    await Bun.write(path.join(tmp.path, "package.json"), "{ not json")
    expect(await run(readManifestName(tmp.path))).toBeUndefined()

    await writeManifest(tmp.path, { name: "big", padding: "x".repeat(64 * 1024) })
    expect(await run(readManifestName(tmp.path))).toBeUndefined()
  })

  test.skipIf(process.platform === "win32")("does not follow a symlinked package.json", async () => {
    await using tmp = await tmpdir()
    const target = path.join(tmp.path, "manifest-target.json")
    await Bun.write(target, JSON.stringify({ name: "linked" }))
    await symlink(target, path.join(tmp.path, "package.json"))
    expect(await run(readManifestName(tmp.path))).toBeUndefined()
  })
})

describe("enrichManifestName", () => {
  test("only fills a missing name on a local Git worktree", async () => {
    await using tmp = await tmpdir()
    await writeManifest(tmp.path, { name: "Acme Workspace" })

    expect(await run(enrichManifestName(info(tmp.path)))).toMatchObject({ name: "Acme Workspace" })
  })

  test("keeps an explicit name and skips non-candidates without touching the path", async () => {
    await using tmp = await tmpdir()
    await writeManifest(tmp.path, { name: "Acme Workspace" })

    const explicit = info(tmp.path, { name: "Explicit" })
    expect(await run(enrichManifestName(explicit))).toBe(explicit)

    const global = info("D:\\missing", { id: ProjectID.global })
    expect(await run(enrichManifestName(global))).toBe(global)

    const notGit = info(tmp.path, { vcs: undefined })
    expect(await run(enrichManifestName(notGit))).toBe(notGit)

    const unc = info("\\\\server\\share\\repo")
    expect(await run(enrichManifestName(unc))).toBe(unc)

    const relative = info("relative/repo")
    expect(await run(enrichManifestName(relative))).toBe(relative)

    const root = info("/")
    expect(await run(enrichManifestName(root))).toBe(root)
  })

  test("leaves the project unchanged when the manifest has no usable name", async () => {
    await using tmp = await tmpdir()
    await writeManifest(tmp.path, { version: "1.0.0" })
    const project = info(tmp.path)

    expect(await run(enrichManifestName(project))).toBe(project)
  })
})
