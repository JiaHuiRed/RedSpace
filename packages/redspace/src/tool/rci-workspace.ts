import path from "node:path"
import { Effect, Stream } from "effect"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { IsolationBoundaryRef } from "@/effect/instance-ref"
import { InstanceState } from "@/effect/instance-state"
import { Filesystem } from "@/util/filesystem"
import type * as Tool from "./tool"

export const excludes = ["!**/.git/**", "!**/node_modules/**", "!**/.redcode/**", "!*.env", "!*.env.*", "!*.lock"]
export type LocalFile = { requested: string; physical: string }

function local(root: string, file: string) {
  return file !== root && Filesystem.contains(root, file) && !/(^|[\\/])\.git([\\/]|$)/i.test(path.relative(root, file))
}

export const workspace = Effect.fnUntraced(function* (fs: AppFileSystem.Interface, ctx: Tool.Context) {
  const instance = yield* InstanceState.context
  const alias = path.resolve(instance.directory)
  const canonical = (file: string) =>
    fs.realPath(file).pipe(
      Effect.map(AppFileSystem.normalizePath),
      Effect.orElseSucceed(() => undefined),
    )
  const root = yield* canonical(alias)
  const boundary = yield* IsolationBoundaryRef
  const isolation = boundary ? yield* canonical(boundary) : undefined
  if (!root || (boundary && (!isolation || !Filesystem.contains(isolation, root)))) {
    throw new Error("The current workspace is unavailable or outside the isolated worktree")
  }

  const files = new Map<string, LocalFile | undefined>()
  const getFile = Effect.fnUntraced(function* (requested: string) {
    if (files.has(requested)) return files.get(requested)
    if (!local(root, requested) && !local(alias, requested)) return
    const physical = yield* canonical(requested)
    const target =
      physical && local(root, physical) && (yield* fs.isFile(physical)) ? { requested, physical } : undefined
    files.set(requested, target)
    return target
  })
  const askRead = Effect.fnUntraced(function* (targets: LocalFile[]) {
    const patterns = new Set<string>()
    for (const target of targets) {
      patterns.add(path.relative(instance.worktree, target.requested))
      patterns.add(path.relative(instance.worktree, target.physical))
      patterns.add(path.relative(instance.worktree, path.resolve(alias, path.relative(root, target.physical))))
    }
    if (patterns.size) yield* ctx.ask({ permission: "read", patterns: [...patterns], always: ["*"], metadata: {} })
  })
  const readSource = Effect.fnUntraced(
    function* (file: string, limit: number) {
      const info = yield* fs.stat(file)
      if (info.type !== "File" || Number(info.size) > limit) return
      const chunks = yield* fs.stream(file, { bytesToRead: limit + 1 }).pipe(Stream.runCollect)
      const bytes = Buffer.concat(chunks)
      if (bytes.length > limit || bytes.includes(0)) return
      return new TextDecoder().decode(bytes)
    },
    Effect.orElseSucceed(() => undefined),
  )
  return { root, alias, getFile, askRead, readSource }
})
