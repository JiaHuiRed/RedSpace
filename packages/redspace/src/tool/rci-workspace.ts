import { SymbolIndex } from "./rci-index"
import path from "node:path"
import { Effect, Schema, Stream } from "effect"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { Glob } from "@redcode-ai/core/util/glob"
import { IsolationBoundaryRef } from "@/effect/instance-ref"
import { InstanceState } from "@/effect/instance-state"
import { Filesystem } from "@/util/filesystem"
import type { Ripgrep } from "@/file/ripgrep"
import type * as Tool from "./tool"

export const excludes = ["!**/.git/**", "!**/node_modules/**", "!**/.redcode/**", "!*.env", "!*.env.*", "!*.lock"]
export const sourceFilter = {
  glob: excludes,
  // Reject binary assets before opening thousands of files to sniff for NUL.
  // Keep text assets, icon.png/route.ts and path-only import hints searchable.
  excludeFileGlob: "*.{png,jpg,jpeg,gif,bmp,webp,ico,avif,ogg,mp3,wav,flac,mp4,webm,glb,blend,bin}".replace(
    /[a-z]/g,
    (letter) => `[${letter}${letter.toUpperCase()}]`,
  ),
}
const scanBudgetMs = 10_000
export const Scope = Schema.optional(Schema.NonEmptyString.check(Schema.isMaxLength(512))).annotate({
  description: "Relative file or directory",
})
const skippedDirectory = /(^|[\\/])(?:\.git|\.redcode|node_modules)([\\/]|$)/i

export type LocalFile = { requested: string; physical: string }

function local(root: string, file: string) {
  return file !== root && Filesystem.contains(root, file) && !/(^|[\\/])\.git([\\/]|$)/i.test(path.relative(root, file))
}

// The same workspace instance can serve context, outline and reference
// calls. Only cache parsed declarations after an authorized live read.
const indexes = new WeakMap<object, SymbolIndex>()

export function untilCancelled(signal: AbortSignal) {
  const stopped = Effect.callback<never>((resume) => {
    const cancel = () => resume(Effect.die(signal.reason))
    if (signal.aborted) return cancel()
    signal.addEventListener("abort", cancel, { once: true })
    return Effect.sync(() => signal.removeEventListener("abort", cancel))
  })
  return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    signal.aborted ? Effect.die(signal.reason) : Effect.raceFirst(effect, stopped)
}

export const workspace = Effect.fnUntraced(function* (fs: AppFileSystem.Interface, ctx: Tool.Context) {
  const instance = yield* InstanceState.context
  const index = indexes.get(instance) ?? new SymbolIndex()
  indexes.set(instance, index)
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

  const scopeFor = Effect.fnUntraced(function* (scope: string | undefined, rg: Ripgrep.Interface) {
    if (scope === undefined)
      return { path: root, file: undefined, paths: undefined, label: undefined, maxDurationMs: scanBudgetMs }
    const requested = path.resolve(alias, scope)
    if (path.isAbsolute(scope) || /^[a-z]:/i.test(scope) || !Filesystem.contains(alias, requested)) {
      throw new Error("Expected a workspace-relative scope")
    }
    const physical = yield* canonical(requested)
    if (
      !physical ||
      !Filesystem.contains(root, physical) ||
      skippedDirectory.test(path.relative(alias, requested)) ||
      skippedDirectory.test(path.relative(root, physical))
    ) {
      throw new Error("Expected an existing scope inside the workspace")
    }
    const relative = path.relative(root, physical)
    const single = !(yield* fs.isDir(physical))
    if (single) {
      // Explicit filenames bypass ripgrep's ignores. Confirm visibility from the workspace root
      // before using the exact path, without opening sibling files or widening a failed lookup.
      if (
        relative !== path.relative(alias, requested) ||
        /[\r\n]/.test(relative) ||
        Glob.match(sourceFilter.excludeFileGlob, path.basename(physical)) ||
        !(yield* fs.isFile(physical))
      )
        throw new Error("Expected a regular file inside the workspace")
      yield* ctx.ask({
        permission: "glob",
        patterns: [relative],
        always: ["*"],
        metadata: { path: root, pattern: relative },
      })
      const visible = yield* rg
        .files({
          cwd: root,
          exact: relative,
          glob: excludes,
          maxDepth: relative.split(path.sep).length,
          signal: ctx.abort,
        })
        .pipe(
          Stream.filter((item) => item === relative),
          Stream.runHead,
          Effect.map((item) => item._tag === "Some"),
          Effect.timeoutOrElse({ duration: "2 seconds", orElse: () => Effect.succeed(false) }),
        )
      ctx.abort.throwIfAborted()
      if (!visible) throw new Error("File scope is excluded or could not be verified")
    }
    return {
      path: physical,
      file: single ? physical : undefined,
      paths: relative ? [relative] : undefined,
      label: relative.split(path.sep).join("/") || ".",
      maxDurationMs: relative ? undefined : scanBudgetMs,
    }
  })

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
  const declarations = (file: string, source: string) =>
    Effect.promise((signal) => index.read(path.resolve(root, file), source, AbortSignal.any([ctx.abort, signal])))
  return { root, alias, scopeFor, getFile, askRead, readSource, declarations }
})
