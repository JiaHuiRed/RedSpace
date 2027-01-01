import path from "path"
import { Effect, Option, Schema } from "effect"
import * as Stream from "effect/Stream"
import fuzzysort from "fuzzysort"
import { InstanceState } from "@/effect/instance-state"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { Ripgrep } from "../file/ripgrep"
import { assertExternalDirectoryEffect, checkWorkspaceHits, searchDiagnosticPath } from "./external-directory"
import DESCRIPTION from "./glob.md" with { type: "text" }
import * as Tool from "./tool"
import { Reference } from "@/reference/reference"

const FUZZY_SCAN_LIMIT = 50_000
const FUZZY_SCAN_BYTES = 8 * 1024 * 1024
const FUZZY_PATH_BYTES = 16 * 1024
// Leave room for warnings and two sets of up to 100 inventory indexes.
const PROGRAM_ROWS_BYTES = 50 * 1024 - 3072

const ProgramPage = Schema.Struct({
  files: Schema.Array(Schema.Struct({
    path: Schema.String, mtime: Schema.optional(Schema.Number), bytes: Schema.optional(Schema.Number),
  })),
  truncated: Schema.Boolean, partial: Schema.Boolean, scanLimited: Schema.Boolean, warning: Schema.optional(Schema.String),
  directory: Schema.optional(Schema.String), visibleBytes: Schema.optional(Schema.Number),
  candidateIndexes: Schema.optional(Schema.Struct({
    sameName: Schema.Array(Schema.Array(Schema.Int)), sameSize: Schema.Array(Schema.Array(Schema.Int)),
  })),
})

export const Parameters = Schema.Struct({
  pattern: Schema.String.annotate({ description: "A glob pattern, or a filename query when fuzzy is true" }),
  path: Schema.optional(Schema.String).annotate({
    description: `Directory. Omit for cwd.`,
  }),
  fuzzy: Schema.optional(Schema.Boolean).annotate({
    description: "Set to true for approximate filename matching instead of glob syntax",
  }),
  inventory: Schema.optional(Schema.Boolean).annotate({ description: "Glob only. Preview sizes, dates and same-name or same-size candidates without modifying files." }),
  maxResults: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
})

function slash(file: string) {
  return path.sep === "\\" ? file.replaceAll("\\", "/") : file
}

export const GlobTool = Tool.define(
  "glob",
  Effect.gen(function* () {
    const rg = yield* Ripgrep.Service
    const fs = yield* AppFileSystem.Service
    const reference = yield* Reference.Service

    return {
      description: DESCRIPTION,
      parameters: Parameters,
      programResult: ProgramPage,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context) =>
        Effect.gen(function* () {
          const ins = yield* InstanceState.context
          yield* ctx.ask({
            permission: "glob",
            // A fuzzy query can return paths outside an exact-pattern grant.
            patterns: params.fuzzy && params.pattern !== "*" ? [params.pattern, "*"] : [params.pattern],
            always: ["*"],
            metadata: {
              pattern: params.pattern,
              path: params.path,
              ...(params.fuzzy && { fuzzy: true }),
            },
          })

          const search = AppFileSystem.resolveFrom(ins.directory, params.path ?? ".")
          yield* reference.ensure(search)
          const info = yield* fs.stat(search).pipe(Effect.catch(() => Effect.succeed(undefined)))
          if (info?.type === "File") {
            throw new Error(`glob path must be a directory: ${search}`)
          }
          // Do not let fuzzy scans through an in-scope directory alias reach an unauthorized target.
          const physical = params.fuzzy || params.inventory ? yield* fs.realPath(search) : search
          const targets = process.platform !== "win32" && physical !== search ? [search, physical] : [physical]
          let workspaceRead = false
          for (const target of targets) {
            const granted = yield* assertExternalDirectoryEffect(ctx, target, {
              bypass: yield* reference.contains(target),
              kind: "directory",
            })
            if (granted) workspaceRead = true
          }

          const diagnosticPath = searchDiagnosticPath(physical, workspaceRead)
          let diagnostic: string | undefined
          const onPartial = (detail = "Some paths could not be inspected.") => {
            diagnostic = detail
          }
          const limit = params.maxResults ?? 100
          const title = path.relative(ins.worktree, search)
          const json = ctx.extra?.programFormat === "json"
          if (params.inventory && params.fuzzy) throw new Error("Use a glob pattern for inventory")
          if (params.fuzzy) {
            const query = slash(params.pattern.trim())
            if (!query || Buffer.byteLength(query) > 512) {
              throw new Error("Fuzzy glob requires a non-empty filename query of at most 512 UTF-8 bytes.")
            }

            const hints =
              search === path.resolve(ins.directory)
                ? yield* rg.fuzzy({ cwd: physical, query, signal: ctx.abort })
                : undefined

            let scanBytes = FUZZY_SCAN_BYTES
            const files = yield* rg.files({ cwd: physical, signal: ctx.abort, onPartial, diagnosticPath }).pipe(
              Stream.take(FUZZY_SCAN_LIMIT + 1),
              Stream.takeWhile((file) => (scanBytes -= Buffer.byteLength(file) + 1) >= 0),
              Stream.runCollect,
            )
            const scanLimited = scanBytes < 0 || files.length > FUZZY_SCAN_LIMIT
            const live = new Set(
              files
                .slice(0, FUZZY_SCAN_LIMIT)
                .map(slash)
                .filter((file) => file !== "." && !path.parse(file).root && !file.split("/").includes("..")),
            )

            // The index can only order paths verified by this live scan.
            const ranked: string[] = []
            for (const hint of hints ?? []) {
              const file = slash(hint)
              if (!live.delete(file)) continue
              ranked.push(file)
              if (ranked.length > limit) break
            }
            if (ranked.length <= limit) {
              // Prepared paths are local to this search instead of entering fuzzysort's global cache.
              ranked.push(
                ...fuzzysort
                  .go(query, Array.from(live, fuzzysort.prepare), { limit: limit + 1 - ranked.length })
                  .map((hit) => hit.target),
              )
            }

            const output: string[] = []
            let pathBytes = FUZZY_PATH_BYTES
            for (const file of ranked.slice(0, limit)) {
              const full = path.resolve(search, file)
              if ((pathBytes -= Buffer.byteLength(json ? JSON.stringify({ path: full }) : full) + 1) < 0) break
              output.push(full)
            }
            if (workspaceRead) yield* checkWorkspaceHits(ctx, output, "names")
            const count = output.length
            const truncated = !!diagnostic || scanLimited || ranked.length > count
            const metadata = { count, truncated, ...(diagnostic ? { partial: true } : {}) }
            if (json) {
              const warning = [
                diagnostic, scanLimited && "Limited candidate scan.", pathBytes < 0 && "Path budget reached.",
              ].filter(Boolean).join(" ")
              return {
                title, metadata,
                output: JSON.stringify({
                  files: output.map((path) => ({ path })), partial: !!diagnostic, truncated, scanLimited, warning: warning || undefined,
                } satisfies typeof ProgramPage.Type),
              }
            }
            if (!count) output.push(truncated ? "No files to show." : "No files found. Try a different filename query.")
            if (truncated) {
              output.push(
                "",
                `(Fuzzy results are incomplete: showing ${count} matches${scanLimited ? " from a limited scan" : ""}. Narrow the path or make the query more specific.)`,
              )
            }
            if (diagnostic) output.push(diagnostic)
            return { title, metadata, output: output.join("\n") }
          }

          let missing = false
          const files = yield* rg.files({ cwd: search, glob: [params.pattern], signal: ctx.abort, onPartial, diagnosticPath }).pipe(
            Stream.mapEffect((file) =>
              Effect.gen(function* () {
                const full = path.resolve(search, file)
                const info = yield* fs.stat(full).pipe(Effect.catch(() => Effect.succeed(undefined)))
                if (!info?.mtime || Option.isNone(info.mtime)) missing = true
                const mtime =
                  info?.mtime.pipe(
                    Option.map((date) => date.getTime()),
                    Option.getOrElse(() => 0),
                  ) ?? 0
                return { path: full, mtime, bytes: info?.type === "File" ? Number(info.size) : undefined }
              }),
            ),
            // A smaller display limit must not change the existing mtime candidate pool.
            Stream.take(101),
            Stream.runCollect,
            Effect.map((chunk) => [...chunk]),
          )

          const scanLimited = files.length > 100
          const displayLimited = files.length > limit
          if (scanLimited) files.length = 100
          files.sort((a, b) => b.mtime - a.mtime)
          if (displayLimited) files.length = limit
          let budgetLimited = false
          if (json) {
            let left = PROGRAM_ROWS_BYTES - Buffer.byteLength(JSON.stringify(search))
            if (left < 0) throw new Error("Directory path exceeds the JSON page budget.")
            for (const [index, file] of files.entries()) {
              const row = params.inventory ? file : { path: file.path }
              if ((left -= Buffer.byteLength(JSON.stringify(row)) + 1) >= 0) continue
              files.length = index
              budgetLimited = true
              break
            }
          }
          if (workspaceRead) yield* checkWorkspaceHits(ctx, files.map((file) => file.path), "names")

          const partial = !!diagnostic || missing
          const truncated = partial || displayLimited || budgetLimited
          const notes = []
          if (scanLimited) notes.push("Only the first 100 candidates were sorted by modification time.")
          if (budgetLimited) notes.push("Path budget reached. Narrow the path or pattern.")
          if (diagnostic) notes.push(`Incomplete search. ${diagnostic}`)
          if (missing) notes.push("Incomplete search. Some file metadata was unavailable.")
          const metadata = { count: files.length, truncated, ...(scanLimited && { scanLimited }), ...(partial ? { partial: true } : {}) }

          if (params.inventory || json) {
            const group = (key: (file: typeof files[number]) => string | number | undefined) => {
              const found = new Map<string | number, number[]>()
              files.forEach((file, index) => {
                const value = key(file)
                if (value === undefined) return
                const rows = found.get(value) ?? []
                rows.push(index)
                found.set(value, rows)
              })
              return [...found.values()].filter((group) => group.length > 1)
            }
            return {
              title: params.inventory ? search : title,
              metadata,
              output: JSON.stringify({
                ...(notes.length && { warning: notes.join(" ") }),
                ...(json && { partial, scanLimited }),
                directory: search, truncated,
                files: params.inventory ? files : files.map(({ path }) => ({ path })),
                ...(params.inventory && {
                  visibleBytes: files.reduce((sum, file) => sum + (file.bytes ?? 0), 0),
                  candidateIndexes: { sameName: group((file) => path.basename(file.path).toLowerCase()), sameSize: group((file) => file.bytes) },
                }),
              }),
            }
          }

          const output = files.map((file) => file.path)
          if (!files.length) output.push("No files found")
          if (displayLimited) {
            const count = files.length
            notes.push(`Showing ${count} match${count === 1 ? "" : "es"}. Narrow the path or pattern for more.`)
          }
          if (notes.length) output.push("", `(${notes.join(" ")})`)
          return { title, metadata, output: output.join("\n") }
        }).pipe(Effect.orDie),
    }
  }),
)
