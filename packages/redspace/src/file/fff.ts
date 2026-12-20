import path from "node:path"
import { Effect, ScopedCache } from "effect"
import type { FileFinderApi } from "@ff-labs/fff-node"
import { InstanceState } from "@/effect/instance-state"

// Never turn an index miss into a negative result. Neither ignore files nor
// watcher events are guaranteed to agree with the current ripgrep traversal.
const open = Effect.fnUntraced(function* (basePath: string) {
  const sdk = yield* Effect.tryPromise(() => import("#fff")).pipe(Effect.orElseSucceed(() => undefined))
  if (!sdk) return
  return yield* Effect.acquireRelease(
    Effect.try(() => {
      const result = sdk.FileFinder.create({
        basePath,
        extraIgnore: [".git/", ".redcode/", "node_modules/", "*.env", "*.env.*", "*.lock"],
        // A glob grant permits path discovery, not background content reads.
        disableMmapCache: true,
        disableContentIndexing: true,
      })
      if (result.ok) return result.value
    }).pipe(Effect.orElseSucceed(() => undefined)),
    (finder) => Effect.sync(() => finder?.destroy()),
  )
})

export const make = Effect.gen(function* () {
  // A scoped query must not start a content scan above its authorized directory.
  const state = yield* InstanceState.make(
    () => ScopedCache.make<string, FileFinderApi | undefined>({ capacity: 2, lookup: open }),
    3,
  )

  const query = Effect.fnUntraced(function* <A>(cwd: string, signal: AbortSignal, run: (finder: FileFinderApi) => A) {
    signal.throwIfAborted()
    const finder = yield* ScopedCache.get(yield* InstanceState.get(state), cwd)
    signal.throwIfAborted()
    if (!finder) return
    return yield* Effect.try(() => {
      if (finder.isDestroyed || finder.isScanning()) return
      return run(finder)
    }).pipe(Effect.orElseSucceed(() => undefined))
  })

  const fuzzy = (input: { cwd: string; query: string; signal: AbortSignal }) =>
    query(input.cwd, input.signal, (finder) => {
      const found = finder.fileSearch(input.query, { pageSize: 100 })
      if (found.ok) return found.value.items.slice(0, 100).map((item) => path.normalize(item.relativePath))
    })

  const sample = (input: { cwd: string; words: string[]; signal: AbortSignal; literal?: boolean }) =>
    query(input.cwd, input.signal, (finder) => {
      // Decoding a large page through Node FFI can cost more than the search itself.
      const found = finder.multiGrep({
        patterns: input.literal ? input.words : input.words.map((word) => word.toLowerCase()),
        smartCase: !input.literal,
        classifyDefinitions: "definition_only",
        pageSize: 128,
        maxMatchesPerFile: 4,
        maxFileSize: 1024 * 1024,
        timeBudgetMs: 12,
        enforceTimeBudget: true,
      })
      if (!found.ok) return
      return found.value.items.slice(0, 128).map((item) => ({
        file: path.normalize(item.relativePath),
        line: item.lineNumber,
        text: item.lineContent.trimEnd(),
      }))
    })

  return { fuzzy, sample }
})
