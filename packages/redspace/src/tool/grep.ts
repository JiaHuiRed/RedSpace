import path from "path"
import { Schema } from "effect"
import { Effect, Option } from "effect"
import { InstanceState } from "@/effect/instance-state"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { Ripgrep } from "../file/ripgrep"
import { assertExternalDirectoryEffect } from "./external-directory"
import { escapeTerm } from "./rci-context"
import DESCRIPTION from "./grep.md" with { type: "text" }
import * as Tool from "./tool"
import { Reference } from "@/reference/reference"

const MAX_LINE_LENGTH = 2000
// 260728 Karina 只展示 100 条，却曾把全部命中收进内存再排序。宽 pattern 在大仓能堆出
// 上百万条（每条带整行文本），加上后面要给每个命中文件 stat 一次拿 mtime 排序，
// stat 次数同样无上限。5000 给 mtime 排序留足候选池，又把内存和 stat 都封住。
const MAX_MATCHES = 5000
const SEARCH_BUDGET = { recordBytes: 256 * 1024, totalBytes: 16 * 1024 * 1024 }

export const Parameters = Schema.Struct({
  pattern: Schema.String.annotate({ description: "The regex pattern to search for in file contents" }),
  or: Schema.optional(
    Schema.Array(Schema.NonEmptyString.check(Schema.isMaxLength(256))).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(11),
    ),
  ).annotate({ description: "Match any literal, including pattern. Case-sensitive; disables regex." }),
  path: Schema.optional(Schema.String).annotate({
    description: "The directory to search in. Defaults to the current working directory.",
  }),
  include: Schema.optional(Schema.String).annotate({
    description: 'File pattern to include in the search (e.g. "*.js", "*.{ts,tsx}")',
  }),
})

export const GrepTool = Tool.define(
  "grep",
  Effect.gen(function* () {
    const fs = yield* AppFileSystem.Service
    const rg = yield* Ripgrep.Service
    const reference = yield* Reference.Service

    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: typeof Parameters.Type, ctx: Tool.Context) =>
        Effect.gen(function* () {
          const words = params.or && [...new Set([params.pattern, ...params.or])]
          if (words && words.some((word) => word.length > 256 || /[\r\n\0]/.test(word)))
            throw new Error("Use single-line literals up to 256 characters with or.")
          const pattern = words ? words.map(escapeTerm).join("|") : params.pattern
          const empty = {
            title: pattern,
            metadata: { matches: 0, truncated: false, capped: false },
            output: "No files found",
          }
          if (!params.pattern) {
            throw new Error("pattern is required")
          }

          yield* ctx.ask({
            permission: "grep",
            patterns: words ?? [pattern],
            always: ["*"],
            metadata: {
              pattern,
              path: params.path,
              include: params.include,
            },
          })

          const ins = yield* InstanceState.context
          const requested = AppFileSystem.resolveFrom(ins.directory, params.path ?? ".")
          yield* reference.ensure(requested)
          const requestedInfo = yield* fs.stat(requested).pipe(Effect.catch(() => Effect.succeed(undefined)))
          yield* assertExternalDirectoryEffect(ctx, requested, {
            bypass: yield* reference.contains(requested),
            kind: requestedInfo?.type === "Directory" ? "directory" : "file",
          })

          const search = AppFileSystem.resolve(requested)
          const info = yield* fs.stat(search).pipe(Effect.catch(() => Effect.succeed(undefined)))
          const cwd = info?.type === "Directory" ? search : path.dirname(search)
          const file = info?.type === "Directory" ? undefined : [path.relative(cwd, search)]

          const result = yield* rg.search({
            cwd,
            pattern,
            glob: params.include ? [params.include] : undefined,
            file,
            maxMatches: MAX_MATCHES,
            budget: SEARCH_BUDGET,
            signal: ctx.abort,
          })
          const incomplete = result.partial || result.oversized || result.byteLimit
          if (!result.items.length && !incomplete) return empty

          const resolvedPaths = new Map<string, string>()
          const rows = result.items.map((item) => {
            const rawPath = item.path.text
            let resolved = resolvedPaths.get(rawPath)
            if (resolved === undefined) {
              resolved = AppFileSystem.resolve(path.isAbsolute(rawPath) ? rawPath : path.join(cwd, rawPath))
              resolvedPaths.set(rawPath, resolved)
            }
            return { path: resolved, line: item.line_number, text: item.lines.text }
          })
          const times = new Map(
            (yield* Effect.forEach(
              [...new Set(rows.map((row) => row.path))],
              Effect.fnUntraced(function* (file) {
                const info = yield* fs.stat(file).pipe(Effect.catch(() => Effect.succeed(undefined)))
                if (!info || info.type === "Directory") return undefined
                return [
                  file,
                  info.mtime.pipe(
                    Option.map((time) => time.getTime()),
                    Option.getOrElse(() => 0),
                  ) ?? 0,
                ] as const
              }),
              { concurrency: 16 },
            )).filter((entry): entry is readonly [string, number] => Boolean(entry)),
          )
          // Only reorder verified hits; an index must never add or remove a literal match.
          const hints =
            words && !file && cwd === path.resolve(ins.directory)
              ? yield* rg.sample({ cwd, words, signal: ctx.abort })
              : undefined
          const declarations = new Map(hints?.map((hit) => [`${path.resolve(cwd, hit.file)}:${hit.line}`, hit.text]))
          const matches = rows.flatMap((row) => {
            const mtime = times.get(row.path)
            if (mtime === undefined) return []
            const priority =
              declarations.size && Number(declarations.get(`${row.path}:${row.line}`) === row.text.trimEnd())
            return [{ ...row, mtime, priority }]
          })
          matches.sort((a, b) => b.priority - a.priority || b.mtime - a.mtime)

          const limit = 100
          const truncated = matches.length > limit
          const final = truncated ? matches.slice(0, limit) : matches
          if (!final.length && !incomplete) return empty

          const total = matches.length
          const found = result.capped || incomplete ? `${total}+` : `${total}`
          const output = [
            ...(result.partial ? ["Incomplete search. Some paths were inaccessible."] : []),
            total
              ? `Found ${found} matches${truncated ? ` (showing first ${limit})` : ""}`
              : "No complete matches to display.",
          ]

          let current = ""
          for (const match of final) {
            if (current !== match.path) {
              if (current !== "") output.push("")
              current = match.path
              output.push(`${match.path}:`)
            }
            const text =
              match.text.length > MAX_LINE_LENGTH ? match.text.substring(0, MAX_LINE_LENGTH) + "..." : match.text
            output.push(`  Line ${match.line}: ${text}`)
          }

          if (truncated) {
            output.push("")
            output.push(
              `(Results truncated: showing ${limit} of ${total} matches (${total - limit} hidden). Consider using a more specific path or pattern.)`,
            )
          }

          if (result.capped) {
            output.push("")
            output.push(
              `(Match collection stopped at ${MAX_MATCHES}; there are more. Ranking by modification time only considered those. Use a more specific path or pattern.)`,
            )
          }

          if (result.oversized) {
            output.push(
              "",
              `(Skipped oversized search records above ${SEARCH_BUDGET.recordBytes / 1024} KiB. Some matching lines may be missing.)`,
            )
          }
          if (result.byteLimit) {
            output.push(
              "",
              `(Search output exceeded ${SEARCH_BUDGET.totalBytes / 1024 / 1024} MiB. Narrow the path or pattern to see more.)`,
            )
          }

          return {
            title: pattern,
            metadata: {
              matches: total,
              truncated: truncated || !!incomplete,
              capped: result.capped,
            },
            output: output.join("\n"),
          }
        }).pipe(Effect.orDie),
    }
  }),
)
