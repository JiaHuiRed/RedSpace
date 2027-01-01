import { createHash } from "node:crypto"
import path from "path"
import { isUtf8 } from "node:buffer"
import type { File } from "effect/FileSystem"
import * as Bom from "@/util/bom"
import { Effect, Equal, Option, Schema } from "effect"
import { InstanceState } from "@/effect/instance-state"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { Ripgrep } from "../file/ripgrep"
import { assertExternalDirectoryEffect, checkWorkspaceHits, searchDiagnosticPath } from "./external-directory"
import { escapeTerm } from "./rci-context"
import DESCRIPTION from "./grep.md" with { type: "text" }
import * as Tool from "./tool"
import { Reference } from "@/reference/reference"
import { Filesystem } from "@/util/filesystem"

const MAX_LINE_LENGTH = 2000
// Reserve space for the cursor and incomplete-scan diagnostics below the shared tool budget.
const PAGE_BYTES = 32 * 1024 - 1024
// 260728 Karina 只展示 100 条，却曾把全部命中收进内存再排序。宽 pattern 在大仓能堆出
// 上百万条（每条带整行文本），加上后面要给每个命中文件 stat 一次拿 mtime 排序，
// stat 次数同样无上限。5000 给 mtime 排序留足候选池，又把内存和 stat 都封住。
const MAX_MATCHES = 5000
const SEARCH_BUDGET = { recordBytes: 256 * 1024, totalBytes: 16 * 1024 * 1024 }

export const Parameters = Schema.Struct({
  pattern: Schema.String,
  literal: Schema.optional(Schema.Boolean),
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
    description: 'File glob, e.g. "*.{ts,tsx}"',
  }),
  exclude: Schema.optional(Schema.NonEmptyString).annotate({ description: 'Glob to skip, e.g. "**/test/**"' }),
  context: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 }))),
  output_mode: Schema.optional(Schema.Literals(["content", "files_with_matches", "count"])),
  maxResults: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
  cursor: Schema.optional(Schema.NonEmptyString.check(Schema.isMaxLength(64))),
})

type Hit = { path: string; rawPath: string; line: number; text: string; start: number; range?: readonly [number, number] }

// Only a bounded excerpt of the matching line is returned. No FileTime or edit receipt.
const readFragment = Effect.fn("Grep.readFragment")(function* (
  fs: AppFileSystem.Interface,
  filePath: string,
  before: File.Info,
  offset: number,
  literal: string,
) {
  const same = (info: File.Info) => info.type === "File" && info.size === before.size && info.dev === before.dev &&
    Equal.equals(info.ino, before.ino) && Equal.equals(info.mtime, before.mtime)
  if ((yield* fs.realPath(filePath)) !== filePath) return
  const file = yield* fs.open(filePath, { flag: "r" })
  if (!same(yield* file.stat)) return
  const sample = Option.getOrUndefined(yield* file.readAlloc(Bom.SNIFF_BYTES))
  if (!sample || Filesystem.isBinaryFile(filePath, sample) || Bom.sniff(sample) !== "utf-8") return

  const needle = Buffer.from(literal)
  const base = Math.max(0, offset - 96)
  const at = offset - base
  yield* file.seek(BigInt(base), "start")
  // One lookahead byte distinguishes an exact UTF-8 boundary from a split character.
  const raw = Option.getOrUndefined(yield* file.readAlloc(at + needle.length + 97))
  if (!raw || !same(yield* file.stat) || !same(yield* fs.stat(filePath))) return
  const bytes = Buffer.from(raw)
  if (!bytes.subarray(at, at + needle.length).equals(needle)) return
  let start = bytes.lastIndexOf(10, at) + 1
  const newline = bytes.indexOf(10, at + needle.length)
  let end = Math.min(newline < 0 ? bytes.length : newline, at + needle.length + 96)
  while ((bytes[start] & 0xc0) === 0x80) start++
  while ((bytes[end] & 0xc0) === 0x80) end--
  if (bytes[end - 1] === 13) end--
  const part = bytes.subarray(start, end)
  if (!isUtf8(part) || part.includes(0)) return
  return { text: part.toString("utf8"), range: [base + start, base + end] as const }
})

function excerpt(line: string, start = 0) {
  const text = line.replace(/\r?\n$/, "")
  if (text.length <= MAX_LINE_LENGTH) return text
  // rg offsets are UTF-8 bytes, not JS string indices.
  const column = start ? Buffer.from(text).toString("utf8", 0, start).length : 0
  const from = Math.min(text.length - MAX_LINE_LENGTH, Math.max(0, column - 400))
  const to = from + MAX_LINE_LENGTH
  const window = text.slice(from, to).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, "")
  return `${from ? "..." : ""}${window}${to < text.length ? "..." : ""}`
}

// Page membership is decided by hits first. Fill the remaining budget with the
// nearest neighbors, merging overlapping windows by file and line number.
function contentPage(hits: Hit[], radius: number, neighbors: Ripgrep.SearchResult["context"]) {
  const files = new Map<string, Map<number, string>>()
  let left = PAGE_BYTES
  let shown = 0
  for (const hit of hits) {
    const lines = files.get(hit.path) ?? new Map<number, string>()
    const fragment = hit.range ? ` (fragment, file bytes [${hit.range[0]}, ${hit.range[1]}))` : ""
    const text = `  Line ${hit.line}${fragment}: ${excerpt(hit.text, hit.start)}`
    const size = Buffer.byteLength(text) + 1 + (lines.size ? 0 : Buffer.byteLength(hit.path) + 3)
    if (size > left) break
    left -= size
    lines.set(hit.line, text)
    files.set(hit.path, lines)
    shown++
  }
  let clipped = false
  if (radius && neighbors) {
    const page = hits.slice(0, shown)
    for (let distance = 1; distance <= radius && !clipped; distance++) {
      for (const hit of page) {
        const lines = files.get(hit.path)!
        const nearby = neighbors.get(hit.rawPath)
        for (const n of [hit.line - distance, hit.line + distance]) {
          const line = nearby?.get(n)
          if (line === undefined || lines.has(n)) continue
          const text = `  ${n}| ${excerpt(line)}`
          const size = Buffer.byteLength(text) + 1
          if (size > left) {
            clipped = true
            continue
          }
          left -= size
          lines.set(n, text)
        }
      }
    }
  }
  const output = Array.from(files, ([file, lines]) => {
    const rows = [...lines]
    if (radius) rows.sort(([a], [b]) => a - b)
    return `${file}:\n${rows.map(([, text]) => text).join("\n")}`
  })
  return { shown, output: output.join("\n\n"), paths: [...files.keys()], clipped }
}

function filePage(entries: [string, number][], count: boolean, incomplete: boolean) {
  const output: string[] = []
  let left = PAGE_BYTES
  for (const [file, n] of entries) {
    const text = count ? `${file}: ${n}${incomplete ? "+" : ""}` : file
    left -= Buffer.byteLength(text) + 1
    if (left < 0) break
    output.push(text)
  }
  return { shown: output.length, output: output.join("\n"), paths: entries.slice(0, output.length).map(([file]) => file), clipped: false }
}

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
          const mode = params.output_mode ?? "content"
          const radius = params.context ?? 0
          if (radius && mode !== "content") throw new Error("context requires output_mode=content")
          if (params.exclude?.startsWith("!")) throw new Error("Use an exclude glob without a leading !")
          const cursor = params.cursor?.match(/^([1-9]\d{0,3})\.([dns])\.([a-f0-9]{16})$/)
          if (params.cursor && !cursor) throw new Error("Invalid grep cursor")
          const offset = Number(cursor?.[1] ?? 0)
          const words = params.or || params.literal ? [...new Set([params.pattern, ...(params.or ?? [])])] : undefined
          if (words && words.some((word) => word.length > 256 || /[\r\n\0]/.test(word)))
            throw new Error("Use single-line literals up to 256 characters.")
          const pattern = words ? words.map(escapeTerm).join("|") : params.pattern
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
              exclude: params.exclude,
              context: radius,
            },
          })

          const ins = yield* InstanceState.context
          const requested = AppFileSystem.resolveFrom(ins.directory, params.path ?? ".")
          yield* reference.ensure(requested)
          const requestedInfo = yield* fs.stat(requested).pipe(Effect.catch(() => Effect.succeed(undefined)))
          const workspaceRead = yield* assertExternalDirectoryEffect(ctx, requested, {
            bypass: yield* reference.contains(requested),
            kind: requestedInfo?.type === "Directory" ? "directory" : "file",
          })

          const search = AppFileSystem.resolve(requested)
          const directory = requestedInfo?.type === "Directory"
          if (process.platform !== "win32" && search !== requested && (radius || words)) {
            yield* assertExternalDirectoryEffect(ctx, search, {
              bypass: yield* reference.contains(search),
              kind: directory ? "directory" : "file",
            })
          }
          const cwd = directory ? search : path.dirname(search)
          const file = directory ? undefined : [path.relative(cwd, search)]
          const glob = params.include ? [params.include] : []
          if (params.exclude) glob.push(`!${params.exclude}`)

          const input = {
            cwd,
            diagnosticPath: searchDiagnosticPath(cwd, workspaceRead, file?.[0]),
            pattern,
            glob,
            file,
            context: radius,
            maxMatches: MAX_MATCHES,
            budget: SEARCH_BUDGET,
            locateOversized: requestedInfo?.type === "File" && mode === "content" && words?.length === 1,
            signal: ctx.abort,
          }
          // Parallel rg can hit the cap on different files across calls. Only pay for
          // serial traversal on clipped directory scans; subsequent pages go straight to it.
          const stable = cursor?.[2] === "s"
          let result = yield* rg.search({ ...input, stable })
          const rescan = directory && !cursor && (result.capped || result.byteLimit)
          if (rescan) result = yield* rg.search({ ...input, stable: true })
          const resolvedPaths = new Map<string, string>()
          const rows: Hit[] = result.items.map((item) => {
            const rawPath = item.path.text
            let resolved = resolvedPaths.get(rawPath)
            if (resolved === undefined) {
              resolved = AppFileSystem.resolve(path.isAbsolute(rawPath) ? rawPath : path.join(cwd, rawPath))
              resolvedPaths.set(rawPath, resolved)
            }
            return {
              path: resolved, rawPath, line: item.line_number, text: item.lines.text, start: item.submatches[0]?.start ?? 0,
            }
          })
          const omitted = result.omitted
          const askRead = (files: string[]) => {
            const patterns = new Set<string>()
            for (const file of files) {
              patterns.add(path.relative(ins.worktree, file))
              if (search !== requested) {
                const alias = directory ? path.resolve(requested, path.relative(search, file)) : requested
                patterns.add(path.relative(ins.worktree, alias))
              }
            }
            return ctx.ask({ permission: "read", patterns: [...patterns], always: ["*"], metadata: {} })
          }
          if (omitted && input.locateOversized && requestedInfo && file) {
            yield* askRead([search])
            ctx.abort.throwIfAborted()
            const fragment = yield* readFragment(fs, search, requestedInfo, omitted.offset, params.pattern).pipe(
              Effect.scoped,
              Effect.timeoutOrElse({ duration: 1500, orElse: () => Effect.void }),
              Effect.catch(() => Effect.void),
            )
            if (fragment) rows.push({ path: search, rawPath: file[0], line: omitted.line, start: 0, ...fragment })
          }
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
          const missing = rows.some((row) => !times.has(row.path))
          const partial = result.partial || missing
          const incomplete = !!(partial || result.oversized || result.byteLimit || result.capped)
          // A cold page must keep its disk order even if FFF becomes ready between calls.
          const hints =
            words && directory && mode === "content" && (!cursor || cursor[2] === "d") &&
            !incomplete && !rescan && rows.length > 1 && Filesystem.contains(ins.directory, cwd)
              ? yield* rg.sample({ cwd, words, signal: ctx.abort, literal: true })
              : undefined
          const declarations = new Map(hints?.map((hit) => [`${path.resolve(cwd, hit.file)}:${hit.line}`, hit.text]))
          const matches = rows.flatMap((row) => {
            const mtime = times.get(row.path)
            if (mtime === undefined) return []
            const priority =
              declarations.size && Number(declarations.get(`${row.path}:${row.line}`) === row.text.trimEnd())
            return [{ ...row, mtime, priority }]
          })
          matches.sort(
            (a, b) => b.priority - a.priority || b.mtime - a.mtime ||
              (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line),
          )
          const total = matches.length
          const counts = new Map<string, number>()
          for (const hit of matches) counts.set(hit.path, (counts.get(hit.path) ?? 0) + 1)
          const size = mode === "content" ? total : counts.size
          const limit = params.maxResults ?? 100
          const page = mode === "content"
            ? contentPage(matches.slice(offset, offset + limit), radius, result.context)
            : filePage([...counts].slice(offset, offset + limit), mode === "count", incomplete)
          const next = offset + page.shown
          let nextCursor: string | undefined
          if (cursor || next < size) {
            // Stateless: never cache source or reuse authorization. Detect changed filters,
            // ordering and live hits instead of silently skipping or repeating results.
            const hash = createHash("sha256").update(JSON.stringify([search, pattern, words, glob, mode, radius]))
            for (const hit of matches) {
              hash.update(JSON.stringify([hit.path, hit.line, hit.text]))
              if (hit.range) hash.update(JSON.stringify(hit.range))
            }
            const fingerprint = hash.digest("hex").slice(0, 16)
            if (cursor && (cursor[3] !== fingerprint || offset >= size))
              throw new Error("Stale grep cursor: results or filters changed. Restart without cursor.")
            if (!page.shown) throw new Error("Search path exceeds the page budget. Narrow the search path.")
            const order = stable || rescan ? "s" : matches[0]?.priority ? "d" : "n"
            if (next < size) nextCursor = `${next}.${order}.${fingerprint}`
          }
          if (workspaceRead && directory) yield* checkWorkspaceHits(ctx, page.paths, "content")
          if ((radius || workspaceRead) && page.paths.length && !omitted) yield* askRead(page.paths)
          const found = `${total}${incomplete ? "+" : ""}`
          const fileCount = `${counts.size}${incomplete ? "+" : ""}`
          const diagnostic = result.timedOut ? "Scan timed out." : result.diagnostic ?? "Some paths were inaccessible."
          const output = [
            ...(result.partial ? [`Incomplete search. ${diagnostic}`] : []),
            ...(missing ? ["Incomplete search. Some matching files no longer have readable metadata."] : []),
            total
              ? `Found ${found} ${found === "1" ? "match" : "matches"} in ${fileCount} ${fileCount === "1" ? "file" : "files"}`
              : incomplete ? "No complete matches to display." : "No files found",
          ]
          if (page.output) output.push(page.output)
          if (page.clipped) output.push("Context truncated. Reduce context or maxResults.")
          if (nextCursor) output.push(`nextCursor: ${nextCursor}`)

          if (result.capped) {
            output.push("")
            output.push(
              `(Match collection stopped at ${MAX_MATCHES}; counts are lower bounds. Narrow the path or pattern.)`,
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
              truncated: !!nextCursor || incomplete || page.clipped,
              ...(partial && { partial: true }),
              capped: result.capped,
              ...(nextCursor && { nextCursor }),
            },
            output: output.join("\n"),
          }
        }).pipe(Effect.orDie),
    }
  }),
)
